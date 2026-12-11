import { readWorkspaceChatDraftBody } from "./helpers/workspace-state";
import {
  openWorkspaceState,
  readWorkspaceState,
  writeWorkspaceState,
} from "../support/workspace-state";
import { test, expect } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { AppState, ConversationState } from "../../src/types";
import { ChatApp } from "./helpers/chat-fixture/harness";
let shell: ChatApp;
test.beforeEach(async () => {
  shell = new ChatApp();
  await shell.prepare();
  await shell.start();
});
test.afterEach(async () => {
  await shell.cleanup();
});
const pixel = {
  reference: 1,
  mimeType: "image/png",
  name: "invented.png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ1sAAAAASUVORK5CYII=",
};
async function draft(workspace: string, paneId: string) {
  return (await shell.cli<AppState>("state")).workspaces.find(
    (w) => w.id === workspace,
  )?.chatDrafts?.[paneId];
}

test("Archived composer attachments leave the renderer and restore from disk", async ({}, info) => {
  const home = await shell.create("Invented active workspace");
  const session = await shell.page.context().newCDPSession(shell.page);
  const usedHeap = async () => {
    await session.send("HeapProfiler.collectGarbage");
    return (await session.send("Runtime.getHeapUsage")).usedSize;
  };
  const initial = await usedHeap();
  const archived: Array<{ workspace: string; paneId: string; index: number }> =
    [];
  for (let index = 0; index < 6; index++) {
    const workspace = await shell.create(`Invented draft ${index}`);
    const chat =
      index % 2 ? await shell.newChat(workspace, "codex") : undefined;
    if (chat)
      await expect
        .poll(async () => (await shell.inspect(chat.id)).status)
        .toBe("ready");
    const paneId =
      chat?.paneId ?? (await shell.workspace(workspace)).activePaneId!;
    const pane = shell.pane(paneId);
    const input = pane.getByRole("textbox", { name: "Message", exact: true });
    await expect(input).toBeEnabled();
    await shell.page.evaluate(
      async ({ workspace, paneId, index }) => {
        // Unique natural-size images prevent both V8 and the image cache from
        // deduplicating away the memory retained by the archived drafts.
        const canvas = document.createElement("canvas");
        canvas.width = 1024;
        canvas.height = 768;
        const context = canvas.getContext("2d")!;
        const image = context.createImageData(canvas.width, canvas.height);
        for (let offset = 0; offset < image.data.length; offset += 65536)
          crypto.getRandomValues(image.data.subarray(offset, offset + 65536));
        for (let alpha = 3; alpha < image.data.length; alpha += 4)
          image.data[alpha] = 255;
        context.putImageData(image, 0, 0);
        await window.cod.invoke({
          op: "conversation.composer",
          workspace,
          paneId,
          text: `Invented unsent draft ${index} [Image 1]`,
          ...(index % 2 === 0 && { provider: "claude" }),
          images: [
            {
              reference: 1,
              mimeType: "image/png",
              name: `invented-${index}.png`,
              data: canvas.toDataURL("image/png").split(",")[1],
            },
          ],
        });
      },
      { workspace, paneId, index },
    );
    await expect(pane.locator(".composer-images img")).toHaveCount(1);
    const edited = `Invented final draft ${index} [Image 1]`;
    await input.fill(edited);
    await expect
      .poll(() => {
        const body = readWorkspaceChatDraftBody(shell.data, workspace, paneId);
        return body ? JSON.parse(body).text : undefined;
      })
      .toBe(edited);
    await shell.cli("workspace", "close", "--id", workspace);
    await shell.cli("workspace", "focus", "--id", home);
    await expect(pane).toHaveCount(0);
    archived.push({ workspace, paneId, index });
  }
  await expect(
    shell.page.getByRole("button", { name: "Overview", exact: true }),
  ).toHaveText("Invented active workspace");
  const retained = (await usedHeap()) - initial;
  await info.attach("archived-composer-heap", {
    body: JSON.stringify({ retainedBytes: retained }),
    contentType: "application/json",
  });
  // The six images contain more than 20 MiB of unique encoded data. Allow
  // ordinary startup and navigation allocations around the collection check.
  expect(retained).toBeLessThan(12 * 1024 * 1024);
  await session.detach();

  for (const { workspace, paneId, index } of archived.slice(0, 2)) {
    await shell.cli("workspace", "reopen", "--id", workspace);
    const pane = shell.pane(paneId);
    await expect(
      pane.getByRole("textbox", { name: "Message", exact: true }),
    ).toHaveValue(`Invented final draft ${index} [Image 1]`);
    const image = pane.locator(".composer-images img");
    await expect(image).toHaveAttribute("alt", `invented-${index}.png`);
    await expect(image).toHaveJSProperty("naturalWidth", 1024);
    if (index === 0) {
      await expect(
        pane.getByRole("button", { name: "Provider", exact: true }),
      ).toHaveText("Claude Code");
    }
  }
});

test("CLI composer updates reach an already hydrated chat with images and skills", async () => {
  await shell.startManagedCodex();
  const workspace = await shell.create("External draft fixture");
  const chat = await shell.newChat(workspace, "codex");
  const input = shell
    .pane(chat.paneId)
    .getByRole("textbox", { name: "Message", exact: true });
  await expect(input).toBeEnabled();
  await shell.cli(
    "conversation",
    "composer",
    "--workspace",
    workspace,
    "--pane-id",
    chat.paneId,
    "--text",
    "External $example [Image 1]",
    "--images",
    JSON.stringify([pixel]),
    "--skills",
    JSON.stringify([{ name: "example", path: shell.file }]),
  );
  await expect(input).toHaveValue("External $example [Image 1]");
  await expect(
    shell.pane(chat.paneId).locator(".composer-images img"),
  ).toHaveCount(1);
  await input.fill("Updated locally $example [Image 1]");
  await expect
    .poll(async () => (await draft(workspace, chat.paneId))?.text)
    .toBe("Updated locally $example [Image 1]");
  expect((await draft(workspace, chat.paneId))?.skills).toEqual([
    { name: "example", path: shell.file },
  ]);
  await shell.create("Another fixture task");
  await shell.cli("workspace", "focus", "--id", workspace);
  await expect(input).toHaveValue("Updated locally $example [Image 1]");
  await shell.cli(
    "conversation",
    "composer",
    "--workspace",
    workspace,
    "--pane-id",
    chat.paneId,
    "--text",
    "Second external draft",
    "--images",
    "[]",
    "--skills",
    "[]",
  );
  await expect(input).toHaveValue("Second external draft");
  await expect(
    shell.pane(chat.paneId).locator(".composer-images img"),
  ).toHaveCount(0);
  await input.press("Enter");
  await expect
    .poll(async () =>
      (await shell.inspect(chat.id)).messages
        .filter((m) => m.role === "user")
        .map((m) => m.text),
    )
    .toContain("Second external draft");
  await expect(input).toHaveValue("");
  await input.fill("Next local draft");
  await expect
    .poll(async () => (await draft(workspace, chat.paneId))?.text)
    .toBe("Next local draft");
  await expect(
    shell.page.getByRole("region", { name: "Draft conflict" }),
  ).toHaveCount(0);
});

for (const choice of ["Keep my message", "Use saved version"])
  test(`Concurrent composer changes survive restart and resolve with ${choice}`, async ({}, info) => {
    const workspace = await shell.create("Conflicting draft fixture");
    const chat = await shell.newChat(workspace, "codex");
    let input = shell
      .pane(chat.paneId)
      .getByRole("textbox", { name: "Message", exact: true });
    await expect(input).toBeEnabled();
    await shell.cli(
      "conversation",
      "composer",
      "--workspace",
      workspace,
      "--pane-id",
      chat.paneId,
      "--text",
      "Baseline [Image 2]",
      "--images",
      JSON.stringify([{ ...pixel, reference: 2, name: "local.png" }]),
    );
    await expect(input).toHaveValue("Baseline [Image 2]");
    await expect(
      shell.pane(chat.paneId).locator(".composer-images img"),
    ).toHaveJSProperty("naturalWidth", 1);
    // A second writer commits before the local keystroke can be saved. Both use
    // production IPC and persistence; no provider inference is needed for the race.
    await input.evaluate(
      async (node, { workspace, paneId, pixel }) => {
        const external = window.cod.invoke({
          op: "conversation.composer",
          workspace,
          paneId,
          text: "External evidence [Image 1]",
          images: [pixel],
          writer: "invented-other-window",
        });
        const field = node as HTMLTextAreaElement;
        field.value = "My unsent local edits [Image 2]";
        field.dispatchEvent(new Event("input", { bubbles: true }));
        await external;
      },
      { workspace, paneId: chat.paneId, pixel },
    );
    const conflict = () =>
      shell.pane(chat.paneId).getByRole("region", { name: "Draft conflict" });
    await expect(conflict()).toBeVisible();
    await expect(input).toHaveValue("My unsent local edits [Image 2]");
    await shell
      .pane(chat.paneId)
      .screenshot({ path: info.outputPath("composer-conflict.png") });
    await expect
      .poll(async () => (await draft(workspace, chat.paneId))?.localDraft?.text)
      .toBe("My unsent local edits [Image 2]");
    await input.fill("My revised local edits [Image 2]");
    await expect
      .poll(async () => (await draft(workspace, chat.paneId))?.localDraft?.text)
      .toBe("My revised local edits [Image 2]");
    await shell.cli(
      "conversation",
      "composer",
      "--workspace",
      workspace,
      "--pane-id",
      chat.paneId,
      "--text",
      "Later external evidence [Image 1]",
      "--images",
      JSON.stringify([pixel]),
    );
    await expect(input).toHaveValue("My revised local edits [Image 2]");
    await input.press("Enter");
    expect((await shell.inspect(chat.id)).messages).toHaveLength(0);
    await shell.stop();
    await shell.start();
    input = shell
      .pane(chat.paneId)
      .getByRole("textbox", { name: "Message", exact: true });
    await expect(input).toHaveValue("My revised local edits [Image 2]");
    await expect(conflict()).toBeVisible();
    await expect(
      shell.pane(chat.paneId).locator(".composer-images img"),
    ).toHaveJSProperty("naturalWidth", 1);
    await conflict().getByRole("button", { name: choice, exact: true }).click();
    await expect(conflict()).toHaveCount(0);
    await expect(input).toHaveValue(
      choice === "Keep my message"
        ? "My revised local edits [Image 2]"
        : "Later external evidence [Image 1]",
    );
    await expect
      .poll(async () => (await draft(workspace, chat.paneId))?.localDraft)
      .toBeUndefined();
    await expect(
      shell.pane(chat.paneId).locator(".composer-images img"),
    ).toHaveJSProperty("naturalWidth", 1);
    await expect(
      shell.pane(chat.paneId).locator(".composer-images .image-reference"),
    ).toHaveText(choice === "Keep my message" ? "[Image 2]" : "[Image 1]");
    await shell.stop();
    await shell.start();
    input = shell
      .pane(chat.paneId)
      .getByRole("textbox", { name: "Message", exact: true });
    await expect(input).toHaveValue(
      choice === "Keep my message"
        ? "My revised local edits [Image 2]"
        : "Later external evidence [Image 1]",
    );
  });

test("CLI updates an already open new-chat draft including its provider", async () => {
  await shell.startManagedCodex();
  const workspace = await shell.create("New draft fixture");
  const opened = await shell.cli<{ paneId: string }>(
    "conversation",
    "draft",
    "--workspace",
    workspace,
  );
  const input = shell
    .pane(opened.paneId)
    .getByRole("textbox", { name: "Message", exact: true });
  await expect(input).toBeEnabled();
  await shell.cli(
    "conversation",
    "composer",
    "--workspace",
    workspace,
    "--pane-id",
    opened.paneId,
    "--text",
    "Draft for Kimi [Image 1]",
    "--provider",
    "kimi",
    "--images",
    JSON.stringify([pixel]),
  );
  await expect(input).toHaveValue("Draft for Kimi [Image 1]");
  await expect(input).toHaveAttribute("placeholder", "Message Kimi...");
  await expect(
    shell.pane(opened.paneId).locator(".composer-images img"),
  ).toHaveCount(1);
  await input.press("Enter");
  await expect(shell.pane(opened.paneId).getByRole("status")).toHaveText(
    "Choose Codex or Claude Code to send this draft.",
  );
  await expect(input).toHaveValue("Draft for Kimi [Image 1]");
  expect(await draft(workspace, opened.paneId)).toMatchObject({
    provider: "kimi",
    text: "Draft for Kimi [Image 1]",
    images: [expect.objectContaining({ mimeType: "image/png" })],
  });
  expect((await shell.cli<AppState>("state")).conversations).toEqual([]);
  expect(await shell.prompts()).toHaveLength(0);

  await shell.cli(
    "conversation",
    "composer",
    "--workspace",
    workspace,
    "--pane-id",
    opened.paneId,
    "--text",
    "Draft for Codex [Image 1]",
    "--provider",
    "codex",
  );
  await expect(input).toHaveValue("Draft for Codex [Image 1]");
  await expect(input).toHaveAttribute("placeholder", "Message Codex...");
  await expect(
    shell.pane(opened.paneId).locator(".composer-images img"),
  ).toHaveCount(1);
  await input.press("Enter");
  await expect
    .poll(async () =>
      (await shell.cli<AppState>("state")).conversations
        .filter((c) => c.workspaceId === workspace)
        .map((c) => c.provider),
    )
    .toEqual(["codex"]);
  await expect
    .poll(() => shell.prompts())
    .toMatchObject([
      {
        message: {
          params: {
            input: expect.arrayContaining([
              expect.objectContaining({ type: "image" }),
            ]),
          },
        },
      },
    ]);
});

test("A delayed snapshot cannot roll back a single composer's acknowledged draft", async () => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Delayed draft snapshot");
  const chat = await shell.newChat(workspace, "codex");
  const input = shell
    .pane(chat.paneId)
    .getByRole("textbox", { name: "Message", exact: true });
  await input.fill("Older invented draft");
  await expect
    .poll(async () => (await draft(workspace, chat.paneId))?.text)
    .toBe("Older invented draft");

  // Capture a real snapshot containing the older autosave, then allow the
  // newer text-only autosave to acknowledge before delivering that snapshot.
  await shell.app!.evaluate(
    ({ BrowserWindow }, { workspace, paneId, conversationId }) => {
      const view = BrowserWindow.getAllWindows()[0].webContents;
      const send = view.send.bind(view);
      let held: unknown[] | undefined;
      view.send = (channel, ...args) => {
        if (channel === "cod:state") {
          const state = args[0] as AppState;
          const draft = state.workspaces.find((w) => w.id === workspace)
            ?.chatDrafts?.[paneId];
          const conversation = state.conversations.find(
            (c) => c.id === conversationId,
          );
          if (
            draft?.text === "Older invented draft" &&
            conversation?.displayName === "Delayed draft snapshot fixture"
          )
            held = args;
          return;
        }
        send(channel, ...args);
      };
      Object.assign(globalThis, {
        releaseOldDraftSnapshot: () => {
          if (!held) throw new Error("No draft snapshot was captured");
          view.send = send;
          send("cod:state", ...held);
        },
      });
    },
    { workspace, paneId: chat.paneId, conversationId: chat.id },
  );
  await shell.cli(
    "conversation",
    "rename",
    "--id",
    chat.id,
    "--name",
    "Delayed draft snapshot fixture",
  );
  await input.fill("Newer invented draft");
  await expect
    .poll(async () => (await draft(workspace, chat.paneId))?.text)
    .toBe("Newer invented draft");
  // Round-trip through the same renderer IPC before delivering the older
  // snapshot, so the completed autosave reply has reached the renderer.
  await shell.page.evaluate(() => window.cod.invoke({ op: "state" }));
  await shell.app!.evaluate(() =>
    (globalThis as any).releaseOldDraftSnapshot(),
  );
  await expect(
    shell.page.getByRole("tab", {
      name: "Delayed draft snapshot fixture",
      exact: true,
    }),
  ).toBeVisible();
  await expect(input).toHaveValue("Newer invented draft");
  await input.fill("Latest invented draft");
  await expect
    .poll(async () => {
      const saved = await draft(workspace, chat.paneId);
      return { text: saved?.text, conflict: Boolean(saved?.localDraft) };
    })
    .toEqual({ text: "Latest invented draft", conflict: false });
  await expect(
    shell.page.getByRole("region", { name: "Draft conflict" }),
  ).toHaveCount(0);
  await input.press("Enter");
  await expect
    .poll(async () =>
      (await shell.inspect(chat.id)).messages.some(
        (message) =>
          message.role === "user" && message.text === "Latest invented draft",
      ),
    )
    .toBe(true);
});

for (const queued of [false, true])
  test(`A single composer keeps its next message when ${queued ? "queueing" : "sending"} with delayed state delivery`, async () => {
    await shell.startManagedCodex(queued ? { steering: "unsupported" } : {});
    const workspace = await shell.create("Send autosave ordering");
    const chat = await shell.newChat(workspace, "codex");
    if (queued) {
      await shell.send(chat.id, "[hold] Invented active request");
      await expect
        .poll(async () => (await shell.inspect(chat.id)).status)
        .toBe("working");
    }
    const input = shell
      .pane(chat.paneId)
      .getByRole("textbox", { name: "Message", exact: true });
    await input.fill("First submitted message");
    await expect
      .poll(async () => (await draft(workspace, chat.paneId))?.text)
      .toBe("First submitted message");
    // Hold state notifications while keeping production operation responses and
    // disk writes real. IPC replies need not arrive after a rendered snapshot.
    await shell.app!.evaluate(({ webContents }) => {
      const view = webContents
        .getAllWebContents()
        .find((v) => v.getURL().endsWith("/index.html"))!;
      const send = view.send.bind(view);
      (globalThis as any).releaseComposerState = () => {
        view.send = send;
      };
      view.send = ((channel: string, ...args: any[]) => {
        if (channel !== "cod:state") send(channel, ...args);
      }) as typeof view.send;
    });
    await input.press("Enter");
    await expect(input).toHaveValue("");
    await input.fill("My follow-up message");
    await expect
      .poll(async () => (await draft(workspace, chat.paneId))?.text)
      .toBe("My follow-up message");
    await expect(
      shell.pane(chat.paneId).getByRole("region", { name: "Draft conflict" }),
    ).toHaveCount(0);
    await shell.app!.evaluate(() => (globalThis as any).releaseComposerState());
    await shell.cli(
      "conversation",
      "rename",
      "--id",
      chat.id,
      "--name",
      "Ordering fixture",
    );
    await expect(input).toHaveValue("My follow-up message");
    await shell.stop();
    await shell.start();
    await expect(
      shell
        .pane(chat.paneId)
        .getByRole("textbox", { name: "Message", exact: true }),
    ).toHaveValue("My follow-up message");
  });

for (const { fails, addsImage } of [
  { fails: false, addsImage: false },
  { fails: true, addsImage: false },
  { fails: false, addsImage: true },
  { fails: true, addsImage: true },
])
  test(`Typing during ${fails ? "failed" : "pending"} admission keeps the next message and attachments${addsImage ? " added during admission" : ""}`, async ({}, info) => {
    await shell.startManagedCodex();
    const workspace = await shell.create("Admission fixture");
    const chat = await shell.newChat(workspace, "codex");
    const input = shell
      .pane(chat.paneId)
      .getByRole("textbox", { name: "Message", exact: true });
    await shell.cli(
      "conversation",
      "composer",
      "--workspace",
      workspace,
      "--pane-id",
      chat.paneId,
      "--text",
      "Submitted evidence [Image 1]",
      "--images",
      JSON.stringify([pixel]),
    );
    await expect(input).toHaveValue("Submitted evidence [Image 1]");
    await shell.app!.evaluate(({ ipcMain }, fails) => {
      const original = (ipcMain as any)._invokeHandlers.get("cod:invoke");
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      (globalThis as any).releaseAdmission = release;
      (globalThis as any).admissionStarted = false;
      ipcMain.removeHandler("cod:invoke");
      ipcMain.handle("cod:invoke", async (event, request) => {
        if (request.op === "conversation.send") {
          (globalThis as any).admissionStarted = true;
          await gate;
          if (fails) throw new Error("Invented admission failure");
        }
        return original(event, request);
      });
    }, fails);
    await input.press("Enter");
    await expect
      .poll(() =>
        shell.app!.evaluate(() => (globalThis as any).admissionStarted),
      )
      .toBe(true);
    await input.fill("Follow-up evidence [Image 1]");
    if (addsImage) {
      await input.evaluate((node, data) => {
        const transfer = new DataTransfer();
        transfer.items.add(
          new File(
            [
              Uint8Array.from(atob(data), (character) =>
                character.charCodeAt(0),
              ),
            ],
            "next-evidence.png",
            { type: "image/png" },
          ),
        );
        node.dispatchEvent(
          new ClipboardEvent("paste", {
            clipboardData: transfer,
            bubbles: true,
            cancelable: true,
          }),
        );
      }, pixel.data);
      await expect(
        shell.pane(chat.paneId).locator(".composer-images img"),
      ).toHaveCount(2);
    }
    const followUp = `Follow-up evidence [Image 1]${addsImage ? "[Image 2]" : ""}`;
    await input.press("Home");
    await input.press("ArrowRight");
    await expect
      .poll(async () => (await draft(workspace, chat.paneId))?.text)
      .toBe(followUp);
    await shell.app!.evaluate(() => (globalThis as any).releaseAdmission());
    await expect
      .poll(async () => (await draft(workspace, chat.paneId))?.text)
      .toBe(followUp);
    await expect(input).toHaveValue(followUp);
    await expect(input).toBeFocused();
    expect(
      await input.evaluate(
        (node) => (node as HTMLTextAreaElement).selectionStart,
      ),
    ).toBe(1);
    await expect(
      shell.pane(chat.paneId).getByRole("region", { name: "Draft conflict" }),
    ).toHaveCount(0);
    // The unchanged attachment was admitted with the submitted text only on
    // success; a failed admission retains it with the new unsent text.
    await expect(
      shell.pane(chat.paneId).locator(".composer-images img"),
    ).toHaveCount((fails ? 1 : 0) + (addsImage ? 1 : 0));
    if (fails) {
      await expect(shell.pane(chat.paneId)).toContainText(
        "Invented admission failure",
      );
      expect((await shell.inspect(chat.id)).messages).toHaveLength(0);
    }
    await shell
      .pane(chat.paneId)
      .screenshot({ path: info.outputPath("admission-composer.png") });
    await shell.stop();
    await shell.start();
    await expect(
      shell
        .pane(chat.paneId)
        .getByRole("textbox", { name: "Message", exact: true }),
    ).toHaveValue(followUp);
    await expect(
      shell.pane(chat.paneId).locator(".composer-images img"),
    ).toHaveCount((fails ? 1 : 0) + (addsImage ? 1 : 0));
  });

test("Composer keeps native composition when the last queued message disappears", async () => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Composition fixture");
  const chat = await shell.newChat(workspace, "codex");
  await shell.send(chat.id, "First test turn [hold]");
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("working");
  await shell.send(chat.id, "Second test turn");
  const pane = shell.pane(chat.paneId);
  const queue = pane.getByRole("region", { name: "Queued messages" });
  await expect(queue).toBeVisible();
  const conversation = await shell.cli<ConversationState>(
    "conversation",
    "inspect",
    "--id",
    chat.id,
  );
  const input = pane.getByRole("textbox", { name: "Message", exact: true });
  await input.fill("left right");
  await input.evaluate((field: HTMLTextAreaElement) => {
    field.setSelectionRange(5, 5);
    const evidence = { blurs: 0 };
    Object.assign(field, { compositionEvidence: evidence });
    field.addEventListener("blur", () => evidence.blurs++);
  });

  await shell.app!.evaluate(async ({ BrowserWindow }) => {
    const { debugger: connection } =
      BrowserWindow.getAllWindows()[0].webContents;
    connection.attach("1.3");
    await connection.sendCommand("Input.imeSetComposition", {
      text: "preedit",
      selectionStart: 7,
      selectionEnd: 7,
    });
  });
  try {
    await expect(input).toHaveValue("left preeditright");
    await shell.cli(
      "conversation",
      "queue-remove",
      "--id",
      chat.id,
      "--message-id",
      conversation.queuedMessages![0].id,
    );
    await expect(queue).toHaveCount(0);
    await expect(input).toBeFocused();
    await shell.app!.evaluate(async ({ BrowserWindow }) => {
      await BrowserWindow.getAllWindows()[0].webContents.debugger.sendCommand(
        "Input.insertText",
        { text: "COMMIT" },
      );
    });
    await expect(input).toHaveValue("left COMMITright");
    expect(
      await input.evaluate(
        (
          field: HTMLTextAreaElement & {
            compositionEvidence?: { blurs: number };
          },
        ) => field.compositionEvidence?.blurs,
      ),
    ).toBe(0);
    expect(
      await input.evaluate((field: HTMLTextAreaElement) => [
        field.selectionStart,
        field.selectionEnd,
      ]),
    ).toEqual([11, 11]);
    await expect
      .poll(async () => (await draft(workspace, chat.paneId))?.text)
      .toBe("left COMMITright");
    expect(await shell.prompts()).toHaveLength(1);
  } finally {
    await shell.app!.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.debugger.detach();
    });
  }
});

test("Composer typing stays responsive with large history and an attachment", async ({}, info) => {
  const backgroundWorkspace = await shell.create("Retained history fixture");
  const background = await shell.newChat(backgroundWorkspace, "codex");
  const workspace = await shell.create("Responsive composer fixture");
  const chat = await shell.newChat(workspace, "codex");
  const image = {
    ...pixel,
    data: Buffer.concat([
      Buffer.from(pixel.data, "base64"),
      Buffer.alloc(1024 * 1024),
    ]).toString("base64"),
  };
  const initial = "Invented unsent message. ".repeat(2000);
  await shell.page.evaluate(
    ({ workspace, paneId, initial, image }) =>
      window.cod.invoke({
        op: "conversation.composer",
        workspace,
        paneId,
        text: initial,
        images: [image],
      }),
    { workspace, paneId: chat.paneId, initial, image },
  );
  await shell.stop();
  const state = readWorkspaceState(shell.data);
  const conversation = state.conversations.find((c) => c.id === chat.id)!;
  conversation.messages = Array.from({ length: 120 }, (_, index) => ({
    id: `fixture-message-${index}`,
    role: index % 2 ? "assistant" : "user",
    text: "Invented history paragraph. ".repeat(100),
    order: index,
  }));
  // Apply pressure through a real retained conversation, not unknown fields
  // that no supported profile can create and UI projection cannot classify.
  const retained = state.conversations.find((c) => c.id === background.id)!;
  retained.messages = Array.from({ length: 120 }, (_, index) => ({
    id: `retained-message-${index}`,
    role: index % 2 ? "assistant" : "user",
    text: "Invented retained history. ".repeat(8400),
    order: index,
  }));
  writeWorkspaceState(shell.data, state);
  await shell.start();
  const input = shell
    .pane(chat.paneId)
    .getByRole("textbox", { name: "Message", exact: true });
  await expect(input).toHaveValue(initial);
  await input.focus();
  await input.evaluate((node) => {
    const field = node as HTMLTextAreaElement;
    field.setSelectionRange(field.value.length, field.value.length);
    (window as any).composerInputFrames = [];
    field.addEventListener("input", () => {
      const start = performance.now();
      requestAnimationFrame(() =>
        (window as any).composerInputFrames.push(performance.now() - start),
      );
    });
  });
  await input.pressSequentially(" Follow-up message");
  for (let index = 0; index < 45; index++) await input.press("Backspace");
  const expected = (initial + " Follow-up message").slice(0, -45);
  await expect(input).toHaveValue(expected);
  await expect(input).toBeFocused();
  const samples = await shell.page.evaluate(async () => {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve()),
    );
    return (window as any).composerInputFrames as number[];
  });
  expect(samples.length).toBe(63);
  const sorted = [...samples].sort((a, b) => a - b);
  const p95 = sorted[Math.floor(sorted.length * 0.95)];
  info.annotations.push({
    type: "input-to-frame-p95-ms",
    description: p95.toFixed(1),
  });
  const performanceFile = info.outputPath("composer-performance.json");
  await writeFile(
    performanceFile,
    JSON.stringify({
      samples: samples.length,
      p95Ms: p95,
      maxMs: sorted.at(-1),
    }),
  );
  await info.attach("composer-performance", {
    path: performanceFile,
    contentType: "application/json",
  });
  expect(p95).toBeLessThan(200);
  await expect
    .poll(async () => {
      const body = readWorkspaceChatDraftBody(
        shell.data,
        workspace,
        chat.paneId,
      );
      return {
        text: body && JSON.parse(body).text,
        bounded: !!body && body.length < 55000 && !body.includes(image.data),
      };
    })
    .toEqual({ text: expected, bounded: true });
  await expect(
    shell.pane(chat.paneId).getByRole("region", { name: "Draft conflict" }),
  ).toHaveCount(0);
});

test("An unseen external edit during send admission remains a genuine conflict", async () => {
  const workspace = await shell.create("External admission fixture");
  const chat = await shell.newChat(workspace, "codex");
  const input = shell
    .pane(chat.paneId)
    .getByRole("textbox", { name: "Message", exact: true });
  await shell.cli(
    "conversation",
    "composer",
    "--workspace",
    workspace,
    "--pane-id",
    chat.paneId,
    "--text",
    "Original message",
  );
  await expect(input).toHaveValue("Original message");
  await shell.app!.evaluate(({ ipcMain, webContents }) => {
    const view = webContents
      .getAllWebContents()
      .find((v) => v.getURL().endsWith("/index.html"))!;
    const send = view.send.bind(view);
    view.send = ((channel: string, ...args: any[]) => {
      if (channel !== "cod:state") send(channel, ...args);
    }) as typeof view.send;
    const original = (ipcMain as any)._invokeHandlers.get("cod:invoke");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    (globalThis as any).releaseAdmission = release;
    (globalThis as any).admissionStarted = false;
    ipcMain.removeHandler("cod:invoke");
    ipcMain.handle("cod:invoke", async (event, request) => {
      if (request.op === "conversation.send") {
        (globalThis as any).admissionStarted = true;
        await gate;
      }
      return original(event, request);
    });
  });
  await input.press("Enter");
  await expect
    .poll(() => shell.app!.evaluate(() => (globalThis as any).admissionStarted))
    .toBe(true);
  await input.evaluate(
    async (node, { workspace, paneId }) => {
      await window.cod.invoke({
        op: "conversation.composer",
        workspace,
        paneId,
        text: "Other writer message",
        writer: "invented-other-writer",
      });
      (node as HTMLTextAreaElement).value = "Local next message";
      node.dispatchEvent(new Event("input", { bubbles: true }));
    },
    { workspace, paneId: chat.paneId },
  );
  await shell.app!.evaluate(() => (globalThis as any).releaseAdmission());
  const conflict = shell
    .pane(chat.paneId)
    .getByRole("region", { name: "Draft conflict" });
  await expect(conflict).toBeVisible();
  await expect(input).toHaveValue("Local next message");
  await expect
    .poll(async () => {
      const saved = await draft(workspace, chat.paneId);
      return { external: saved?.text, local: saved?.localDraft?.text };
    })
    .toEqual({ external: "Other writer message", local: "Local next message" });
});

test("A saved image held during a draft conflict keeps both writers' attachments", async () => {
  const workspace = await shell.create("Delayed image fixture");
  const chat = await shell.newChat(workspace, "codex");
  const pane = shell.pane(chat.paneId);
  const input = pane.getByRole("textbox", { name: "Message", exact: true });
  const retained = { ...pixel, reference: 2, name: "retained.png" };
  await shell.app!.evaluate(({ ipcMain }) => {
    const handler = (ipcMain as any)._invokeHandlers.get("cod:invoke");
    const test = { started: 0, release: () => {} };
    const gate = new Promise<void>((resolve) => {
      test.release = resolve;
    });
    (globalThis as any).attachmentRead = test;
    ipcMain.removeHandler("cod:invoke");
    ipcMain.handle("cod:invoke", async (event, request) => {
      const result = await handler(event, request);
      if (request.op === "conversation.attachment") {
        test.started++;
        await gate;
      }
      return result;
    });
  });
  const save = (text: string, images: (typeof pixel)[]) =>
    shell.cli(
      "conversation",
      "composer",
      "--workspace",
      workspace,
      "--pane-id",
      chat.paneId,
      "--text",
      text,
      "--images",
      JSON.stringify(images),
    );
  await save("Original [Image 1] [Image 2]", [pixel, retained]);
  await expect(input).toHaveValue("Original [Image 1] [Image 2]");
  await expect
    .poll(() =>
      shell.app!.evaluate(() => (globalThis as any).attachmentRead.started),
    )
    .toBe(2);
  await pane
    .getByRole("button", { name: "Remove image", exact: true })
    .first()
    .click();
  await expect(input).toHaveValue("Original  [Image 2]");
  await save("Other writer [Image 1]", [pixel]);
  const conflict = pane.getByRole("region", { name: "Draft conflict" });
  await expect(conflict).toBeVisible();
  await shell.app!.evaluate(() => (globalThis as any).attachmentRead.release());
  await expect
    .poll(async () => {
      const saved = await draft(workspace, chat.paneId);
      return {
        external: saved?.text,
        externalImages: saved?.images,
        local: saved?.localDraft?.text,
        localImages: saved?.localDraft?.images,
      };
    })
    .toEqual({
      external: "Other writer [Image 1]",
      externalImages: [pixel],
      local: "Original  [Image 2]",
      localImages: [retained],
    });
  expect(await shell.prompts()).toHaveLength(0);
  await conflict.getByRole("button", { name: "Keep my message" }).click();
  await expect
    .poll(async () => (await draft(workspace, chat.paneId))?.images)
    .toEqual([retained]);
  await expect(pane.locator(".composer-images img")).toHaveJSProperty(
    "naturalWidth",
    1,
  );
});

test("Stop leaves a deferred Enter as a draft when the admission snapshot arrives later", async () => {
  await shell.startManagedCodex({ steering: "unsupported" });
  const workspace = await shell.create("Invented delayed Stop");
  const chat = await shell.newChat(workspace, "codex");
  const pane = shell.pane(chat.paneId);
  const input = pane.getByRole("textbox", { name: "Message", exact: true });
  const stop = pane.getByRole("button", { name: "Stop", exact: true });
  const inspect = () =>
    shell.cli<ConversationState>("conversation", "inspect", "--id", chat.id);
  const initial = "Invented initial stopped turn [hold]";
  const first = "Invented durable parked post";
  const next = "Invented Enter from before Stop";
  await shell.send(chat.id, initial);
  await expect(stop).toBeVisible();

  await shell.app!.evaluate(({ webContents }) => {
    const view = webContents
      .getAllWebContents()
      .find((contents) => contents.getURL().endsWith("/index.html"))!;
    const send = view.send.bind(view);
    Object.assign(globalThis, {
      releaseStoppedComposerState: () => {
        view.send = send;
      },
    });
    view.send = ((channel: string, ...args: unknown[]) => {
      if (channel !== "cod:state") send(channel, ...args);
    }) as typeof view.send;
  });
  const release = () =>
    shell.app!.evaluate(() =>
      (globalThis as any).releaseStoppedComposerState(),
    );
  try {
    await input.fill(first);
    await input.press("Enter");
    await expect(input).toHaveValue("");
    await input.fill(next);
    await input.press("Enter");
    await expect
      .poll(async () =>
        (await inspect()).queuedMessages?.map(({ text }) => text),
      )
      .toEqual([first]);
    await stop.click();
    await expect
      .poll(inspect)
      .toMatchObject({ status: "ready", queueStopped: true });
    await release();
    await shell.cli("conversation", "show", "--id", chat.id);
    await expect(pane.getByText("Paused", { exact: true })).toBeVisible();
    await expect
      .poll(async () => (await draft(workspace, chat.paneId))?.text)
      .toBe(next);
    // Let a post-admission continuation run and still require the explicit
    // Stop to hold both the native turn and the original durable FIFO head.
    await pane.evaluate(async () => {
      for (let frame = 0; frame < 3; frame++)
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve()),
        );
    });
    await expect(input).toHaveValue(next);
    expect(await inspect()).toMatchObject({
      status: "ready",
      queueStopped: true,
    });
    expect((await inspect()).queuedMessages?.map(({ text }) => text)).toEqual([
      first,
    ]);
    expect(await shell.prompts()).toHaveLength(1);

    await input.press("Enter");
    await expect
      .poll(async () =>
        (await shell.prompts()).map(
          ({ message }) =>
            (message?.params?.input as { text?: string }[])?.[0]?.text,
        ),
      )
      .toEqual([initial, first, next]);
  } finally {
    await release();
  }
});

test("An uncertain native steer keeps the next Enter as a draft", async () => {
  await shell.startManagedCodex({ steering: "uncertain" });
  const workspace = await shell.create("Invented uncertain steer");
  const chat = await shell.newChat(workspace, "codex");
  const inspect = () =>
    shell.cli<ConversationState>("conversation", "inspect", "--id", chat.id);
  await shell.send(chat.id, "Invented initial turn [hold]");
  await expect.poll(async () => (await inspect()).status).toBe("working");
  const input = shell
    .pane(chat.paneId)
    .getByRole("textbox", { name: "Message", exact: true });
  const first = "Invented follow-up without a receipt";
  const next = "Invented next message to retain";
  await input.fill(first);
  await input.press("Enter");
  await expect(input).toHaveValue("");
  await expect
    .poll(async () =>
      (await shell.records()).filter(
        ({ message }) => message?.method === "turn/steer",
      ),
    )
    .toHaveLength(1);
  await input.fill(next);
  await input.press("Enter");
  await shell.configureManagedCodex({ steering: "silent" });
  await expect
    .poll(async () =>
      (await inspect()).queuedMessages?.map(({ text, status }) => ({
        text,
        status,
      })),
    )
    .toEqual([{ text: first, status: "uncertain" }]);
  await expect
    .poll(async () => (await draft(workspace, chat.paneId))?.text)
    .toBe(next);
  await expect(input).toHaveValue(next);
  expect(await shell.prompts()).toHaveLength(1);
  expect((await inspect()).queuedMessages?.map(({ text }) => text)).toEqual([
    first,
  ]);
});

for (const scenario of [
  "accepted",
  "rejected then retried",
  "rapid Enter",
  "edited after Enter",
  "unconfirmed",
] as const) {
  test(`Enter clears the existing chat composer before save and send admission replies (${scenario})`, async ({}, info) => {
    const rejected = scenario === "rejected then retried";
    const uncertain = scenario === "unconfirmed";
    const sendsNext = scenario === "rapid Enter";
    await shell.startManagedCodex();
    const workspace = await shell.create("Invented immediate send");
    const chat = await shell.newChat(workspace, "codex");
    const pane = () => shell.pane(chat.paneId);
    const input = () =>
      pane().getByRole("textbox", { name: "Message", exact: true });
    const submitted = "Submit this unchanged invented message";
    const next = "Keep the separate next invented draft";
    const nativeInputs = async () =>
      (await shell.records())
        .filter(({ message }) =>
          ["turn/start", "turn/steer"].includes(message?.method ?? ""),
        )
        .map(
          ({ message }) =>
            (message?.params?.input as { text?: string }[])?.[0]?.text,
        );
    await shell.app!.evaluate(
      ({ ipcMain }, { text, rejected, uncertain }) => {
        const handlers = (ipcMain as any)._invokeHandlers;
        const original = handlers.get("cod:invoke");
        const barriers: Record<
          string,
          { waiting: boolean; release: () => void }
        > = {};
        const gates = new Map<string, Promise<void>>();
        for (const op of ["conversation.composer", "conversation.send"]) {
          gates.set(
            op,
            new Promise<void>((release) => {
              barriers[op] = { waiting: false, release };
            }),
          );
        }
        Object.assign(globalThis, { immediateComposerBarriers: barriers });
        ipcMain.removeHandler("cod:invoke");
        ipcMain.handle("cod:invoke", async (event, request) => {
          const barrier = barriers[request.op];
          if (request.text !== text || !barrier || barrier.waiting)
            return original(event, request);
          if (request.op === "conversation.composer") {
            const result = await original(event, request);
            barrier.waiting = true;
            await gates.get(request.op);
            return result;
          }
          barrier.waiting = true;
          await gates.get(request.op);
          if (uncertain) throw new Error("Invented lost admission reply");
          return original(
            event,
            rejected
              ? { ...request, draftVersion: "stale-invented-version" }
              : request,
          );
        });
      },
      { text: submitted, rejected, uncertain },
    );
    const atGate = (op: string) =>
      shell.app!.evaluate(
        (_electron, op) =>
          (globalThis as any).immediateComposerBarriers[op].waiting,
        op,
      );
    const release = (op: string) =>
      shell.app!.evaluate(
        (_electron, op) =>
          (globalThis as any).immediateComposerBarriers[op].release(),
        op,
      );
    try {
      await input().fill(submitted);
      await expect.poll(() => atGate("conversation.composer")).toBe(true);
      await input().press("Enter");
      await expect(input()).toHaveValue("", { timeout: 1000 });
      await expect(input()).toBeFocused();
      const first = () =>
        pane().locator(".chat-message.user").filter({ hasText: submitted });
      await expect(first()).toHaveCount(1);
      const originalTime = await first()
        .locator("time")
        .getAttribute("datetime");
      expect(originalTime).toBeTruthy();
      expect(await shell.prompts()).toHaveLength(0);
      await shell.page.screenshot({
        path: info.outputPath("composer-before-admission.png"),
      });
      await input().fill(next);
      if (sendsNext || uncertain || scenario === "edited after Enter")
        await input().press("Enter");
      const nextDraft =
        scenario === "edited after Enter" ? next + " edited" : next;
      if (nextDraft !== next) await input().fill(nextDraft);
      await release("conversation.composer");
      await expect.poll(() => atGate("conversation.send")).toBe(true);
      await expect(input()).toHaveValue(nextDraft);
      expect(await shell.prompts()).toHaveLength(0);
      if (scenario === "accepted") {
        using db = openWorkspaceState(shell.data);
        db.exec("BEGIN IMMEDIATE");
        try {
          await release("conversation.send");
          await expect
            .poll(async () =>
              (await shell.inspect(chat.id)).messages.some(
                ({ role, text }) => role === "user" && text === submitted,
              ),
            )
            .toBe(true);
          const checkpoint = readWorkspaceState(shell.data).conversations.find(
            ({ id }) => id === chat.id,
          );
          expect(
            checkpoint?.messages.some(({ text }) => text === submitted),
          ).toBe(false);
          expect(await nativeInputs()).toEqual([]);
          await expect(first().getByRole("status")).toHaveText("Sending…");
          await expect(input()).toHaveValue(next);
        } finally {
          db.exec("ROLLBACK");
        }
      } else await release("conversation.send");
      if (uncertain) {
        const transcript = pane().getByRole("region", {
          name: "Conversation transcript",
        });
        await expect(
          transcript.getByText("Delivery unconfirmed", { exact: true }),
        ).toBeVisible();
        await expect(
          transcript.getByRole("button", { name: "Retry", exact: true }),
        ).toHaveCount(0);
        await expect(input()).toHaveValue(next);
        expect(await shell.prompts()).toHaveLength(0);
        expect((await draft(workspace, chat.paneId))?.text).toBe(submitted);
        return;
      }
      if (rejected) {
        await expect(
          pane()
            .getByRole("status")
            .filter({ hasText: /^Not sent$/ }),
        ).toBeVisible();
        await expect(input()).toHaveValue(nextDraft);
        expect(await shell.prompts()).toHaveLength(0);
        await expect
          .poll(async () => (await draft(workspace, chat.paneId))?.text)
          .toBe(submitted);
        const retry = pane().getByRole("button", {
          name: "Retry",
          exact: true,
        });
        await retry.focus();
        await expect(retry).toBeFocused();
        await shell.page.screenshot({
          path: info.outputPath("composer-post-retry.png"),
        });
        await retry.press("Enter");
      }
      const expectedInputs = sendsNext ? [submitted, next] : [submitted];
      await expect.poll(nativeInputs).toEqual(expectedInputs);
      await expect(first()).toHaveCount(1);
      await expect(first().locator("time")).toHaveAttribute(
        "datetime",
        originalTime!,
      );
      const savedNext = sendsNext ? "" : nextDraft;
      await expect(input()).toHaveValue(savedNext);
      await expect
        .poll(async () => (await draft(workspace, chat.paneId))?.text)
        .toBe(savedNext);
      await shell.stop();
      await shell.start();
      await expect(input()).toHaveValue(savedNext);
      await expect(first()).toHaveCount(1);
      if (sendsNext)
        await expect(
          pane().locator(".chat-message.user").filter({ hasText: next }),
        ).toHaveCount(1);
      expect(await nativeInputs()).toEqual(expectedInputs);
    } finally {
      if (shell.app) {
        await release("conversation.composer").catch(() => undefined);
        await release("conversation.send").catch(() => undefined);
      }
    }
  });
}
