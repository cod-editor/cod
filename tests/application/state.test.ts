import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { ApplicationStateStore } from "../../src/application/state.ts";
import { conversationAttention } from "../../src/ui/navigation-model.ts";
import type { ImageAttachment } from "../../src/providers/types.ts";
import type { ConversationState, WorkspaceState } from "../../src/types.ts";
import {
  openWorkspaceState,
  readWorkspaceState,
} from "../support/workspace-state.ts";

test("a failed layout checkpoint preserves intervening chat state and object identity", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cod-rollback-"));
  const store = new ApplicationStateStore(directory);
  try {
    await store.load();
    const conversation: ConversationState = {
      id: "chat",
      workspaceId: "workspace",
      paneId: "chat-pane",
      provider: "claude",
      nativeId: "fixture-native",
      cwd: directory,
      status: "ready",
      messages: [],
      tools: [],
      pendingPermissions: [],
    };
    await store.change(() => {
      store.data.activeWorkspaceId = "workspace";
      store.data.conversations.push(conversation);
    });

    using database = openWorkspaceState(directory);
    database.exec(`
      CREATE TRIGGER reject_layout BEFORE INSERT ON records
      BEGIN SELECT RAISE(FAIL, 'Invented layout save failure'); END;
    `);
    const checkpoint = store.persist.bind(store);
    const failWhileSaving = async (
      operation: () => Promise<unknown>,
      live: () => void,
    ) => {
      let enter!: () => void;
      let resume!: () => void;
      const entered = new Promise<void>((resolve) => (enter = resolve));
      const gate = new Promise<void>((resolve) => (resume = resolve));
      store.persist = async (...args) => {
        enter();
        await gate;
        await checkpoint(...args);
      };
      const rejected = assert.rejects(
        operation(),
        /Invented layout save failure/,
      );
      try {
        await entered;
        live();
      } finally {
        resume();
        await rejected;
        store.persist = checkpoint;
      }
    };
    const queued = {
      id: "queued",
      text: "Next prompt",
      status: "queued",
    } satisfies NonNullable<ConversationState["queuedMessages"]>[number];
    const pending = { messageId: "pending" };
    await failWhileSaving(
      () =>
        store.changeLayout(() => {
          store.data.activeWorkspaceId = "phantom";
        }),
      () => {
        conversation.queuedMessages = [queued];
        conversation.claudeSubmission = pending;
        conversation.taskStatus = "failed";
        conversation.completionRevision = 2;
      },
    );

    assert.equal(store.data.activeWorkspaceId, "workspace");
    assert.equal(store.conversation(conversation.id), conversation);
    assert.equal(conversation.queuedMessages?.[0], queued);
    assert.equal(conversation.claudeSubmission, pending);
    assert.equal(conversation.taskStatus, "failed");
    assert.equal(conversation.completionRevision, 2);
    assert.equal(readWorkspaceState(directory).activeWorkspaceId, "workspace");

    await failWhileSaving(
      () =>
        store.changeConversation(conversation, () => {
          conversation.displayName = "Failed rename";
          store.edit(queued, () => {
            queued.text = "Failed edit";
          });
        }),
      () => {
        conversation.messages.push({
          id: "live",
          role: "assistant",
          order: 1,
          text: "Arrived while saving",
        });
        conversation.taskStatus = "review";
      },
    );
    assert.equal(conversation.displayName, undefined);
    assert.equal(queued.text, "Next prompt");
    assert.equal(conversation.queuedMessages?.[0], queued);

    const earlier = {
      id: "earlier",
      text: "Earlier prompt",
      status: "sending",
    } as const;
    const rejectedPost = {
      id: "rejected",
      text: "Rejected prompt",
      status: "queued",
    } as const;
    conversation.queuedMessages = [earlier, queued];
    await failWhileSaving(
      () =>
        store.change(() =>
          store.appendQueuedMessage(conversation, rejectedPost),
        ),
      () => {
        // The native receipt removes an earlier head, replacing the list
        // while the operation's new post is still waiting for its checkpoint.
        conversation.queuedMessages = conversation.queuedMessages!.filter(
          (entry) => entry !== earlier,
        );
      },
    );
    assert.deepEqual(conversation.queuedMessages, [queued]);
    assert.equal(conversation.queuedMessages?.[0], queued);

    database.exec("DROP TRIGGER reject_layout;");
    await store.persist();
    const saved = readWorkspaceState(directory).conversations[0]!;
    assert.deepEqual(saved.queuedMessages, [queued]);
    assert.deepEqual(saved.claudeSubmission, pending);
    assert.equal(saved.displayName, undefined);
    assert.equal(saved.messages[0]?.id, "live");
    assert.equal(saved.taskStatus, "review");
    assert.equal(saved.completionRevision, 2);
  } finally {
    store.beginShutdown();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("state transactions serialize and publish only durable commits", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cod-state-"));
  const store = new ApplicationStateStore(directory);
  const restored = new ApplicationStateStore(directory);
  try {
    await store.load();
    assert.deepEqual(store.data.workspaces, []);
    const seen: string[] = [];
    store.onDidChange = (state) => seen.push(state.activeWorkspaceId!);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = store.change(async () => {
      await gate;
      store.data.activeWorkspaceId = "first";
    });
    const second = store.change(() => {
      assert.equal(store.data.activeWorkspaceId, "first");
      store.data.activeWorkspaceId = "second";
    });
    release();
    await Promise.all([first, second]);
    assert.deepEqual(seen, ["first", "second"]);
    assert.equal(readWorkspaceState(directory).activeWorkspaceId, "second");
    await assert.rejects(
      store.change(() => {
        store.data.activeWorkspaceId = "failed";
        throw new Error("rejected");
      }),
    );
    assert.equal(store.data.activeWorkspaceId, "second");
    await store.change(() => {
      store.data.activeWorkspaceId = "third";
    });
    await restored.load();
    assert.equal(restored.data.activeWorkspaceId, "third");
  } finally {
    store.beginShutdown();
    await Promise.all([store.close(), restored.close()]);
    await rm(directory, { recursive: true, force: true });
  }
});

test("queue admission saves the post and draft atomically without consuming other chat checkpoints", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const directory = await mkdtemp(path.join(os.tmpdir(), "cod-queue-save-"));
  const store = new ApplicationStateStore(directory);
  const reopened = new ApplicationStateStore(directory);
  try {
    await store.load();
    const draft = {
      text: "Submitted text",
      version: "original",
      writer: "composer",
    };
    await store.change(() => {
      store.data.activeWorkspaceId = "work";
      store.data.workspaces.push({
        id: "work",
        name: "Workspace",
        folders: [],
        panes: [
          { id: "chat-pane", kind: "conversation", conversationId: "chat" },
          { id: "other-pane", kind: "conversation", conversationId: "other" },
        ],
        activePaneId: "chat-pane",
        groups: [
          {
            id: "group",
            paneIds: ["chat-pane", "other-pane"],
            activePaneId: "chat-pane",
          },
        ],
        groupLayout: { type: "leaf", paneId: "group" },
        activeGroupId: "group",
        chatDrafts: { "chat-pane": draft },
      });
      const chat: ConversationState = {
        id: "chat",
        workspaceId: "work",
        paneId: "chat-pane",
        provider: "codex",
        nativeId: "invented-native",
        status: "working",
        cwd: directory,
        messages: [],
        tools: [],
        pendingPermissions: [],
      };
      store.data.conversations.push(chat, {
        ...chat,
        id: "other",
        paneId: "other-pane",
        messages: [],
      });
    });
    const chat = store.conversation("chat");
    const other = store.conversation("other");
    const draftAt = () => store.workspace("work").chatDrafts?.["chat-pane"];
    const post = { id: "queued", text: draft.text, status: "queued" } as const;
    const commit = () =>
      store.changeConversationAndDraft(chat, () => {
        store.appendQueuedMessage(chat, post);
        if (draftAt()?.version === draft.version)
          store.workspace("work").chatDrafts!["chat-pane"] = {
            text: "",
            version: "cleared",
            writer: draft.writer,
            clearedFromVersion: draft.version,
          };
      });
    using database = openWorkspaceState(directory);
    database.exec(`
      CREATE TRIGGER reject_draft BEFORE INSERT ON records
      WHEN NEW.kind = 'draft-chat'
      BEGIN SELECT RAISE(FAIL, 'Invented draft write failure'); END;
      CREATE TRIGGER reject_unrelated BEFORE INSERT ON records
      WHEN NOT (NEW.kind = 'draft-chat' OR (NEW.kind = 'conversation' AND NEW.id = 'chat'))
      BEGIN SELECT RAISE(FAIL, 'Unexpected unrelated row write'); END;
    `);
    other.messages.push({
      id: "live",
      role: "assistant",
      order: 0,
      text: "New reply",
    });
    store.scheduleConversationCheckpoint(other.id);
    await assert.rejects(commit(), /Invented draft write failure/);
    const rejected = readWorkspaceState(directory);
    assert.deepEqual(rejected.workspaces[0]!.chatDrafts?.["chat-pane"], draft);
    assert.equal(rejected.conversations[0]!.queuedMessages, undefined);
    assert.deepEqual(draftAt(), draft);
    assert.equal(chat.queuedMessages, undefined);
    assert.equal(other.messages[0]?.id, "live");

    database.exec("DROP TRIGGER reject_draft");
    await commit();
    const accepted = readWorkspaceState(directory);
    assert.deepEqual(accepted.conversations[0]!.queuedMessages, [post]);
    assert.equal(
      accepted.workspaces[0]!.chatDrafts?.["chat-pane"]?.clearedFromVersion,
      draft.version,
    );
    assert.equal(accepted.conversations[1]!.messages.length, 0);
    database.exec("DROP TRIGGER reject_unrelated");
    t.mock.timers.tick(2_000);
    await store.serialize(() => undefined);
    await store.close();
    await reopened.load();
    assert.deepEqual(reopened.conversation(chat.id).queuedMessages, [post]);
    assert.deepEqual(
      reopened.workspace("work").chatDrafts?.["chat-pane"],
      draftAt(),
    );
    assert.deepEqual(reopened.conversation(other.id).messages, other.messages);
  } finally {
    store.beginShutdown();
    await Promise.all([store.close(), reopened.close()]);
    await rm(directory, { recursive: true, force: true });
  }
});

test("browser checkpoints save navigation without consuming other pending writes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const directory = await mkdtemp(path.join(os.tmpdir(), "cod-browser-save-"));
  const store = new ApplicationStateStore(directory);
  try {
    await store.load();
    const workspace: WorkspaceState = {
      id: "work",
      name: "Invented workspace",
      folders: [],
      panes: [
        { id: "draft", kind: "document" },
        { id: "web", kind: "browser", browserId: "browser" },
      ],
      activePaneId: "draft",
      groups: [
        { id: "group", paneIds: ["draft", "web"], activePaneId: "draft" },
      ],
      groupLayout: { type: "leaf", paneId: "group" },
      activeGroupId: "group",
      chatDrafts: { draft: { text: "Retained draft" } },
    };
    const browser = {
      id: "browser",
      workspaceId: workspace.id,
      paneId: "web",
      url: "about:blank",
      title: "Original",
      loading: false,
      visible: true,
      canGoBack: false,
      canGoForward: false,
    };
    const chat: ConversationState = {
      id: "chat",
      nativeId: "invented-session",
      workspaceId: workspace.id,
      paneId: "draft",
      provider: "codex",
      status: "ready",
      messages: [],
      tools: [],
      pendingPermissions: [],
      cwd: directory,
    };
    await store.change(() => {
      store.data.workspaces.push(workspace);
      store.data.activeWorkspaceId = workspace.id;
      store.data.browsers.push(browser);
      store.data.conversations.push(chat);
    });

    using database = openWorkspaceState(directory);
    database.exec(`
      CREATE TRIGGER browser_checkpoint_insert BEFORE INSERT ON records
      WHEN NEW.kind NOT IN ('meta', 'workspace', 'browser')
      BEGIN SELECT RAISE(FAIL, 'Browser checkpoint rewrote other records'); END;
      CREATE TRIGGER browser_checkpoint_delete BEFORE DELETE ON records
      WHEN OLD.kind NOT IN ('meta', 'workspace', 'browser')
      BEGIN SELECT RAISE(FAIL, 'Browser checkpoint deleted other records'); END;
    `);
    const flush = async (ms: number) => {
      t.mock.timers.tick(ms);
      await store.serialize(() => undefined);
    };
    browser.url = "https://example.invalid/invented";
    browser.title = "Updated title";
    workspace.activePaneId = workspace.groups[0]!.activePaneId = "web";
    chat.messages.push({
      id: "new",
      role: "assistant",
      order: 0,
      text: "New reply",
    });
    store.scheduleConversationCheckpoint(chat.id);
    store.scheduleBrowserPersist();
    await flush(100);

    const saved = readWorkspaceState(directory);
    assert.deepEqual(saved.browsers, [browser]);
    assert.equal(saved.workspaces[0]!.activePaneId, "web");
    assert.equal(
      saved.workspaces[0]!.chatDrafts?.draft?.text,
      "Retained draft",
    );
    assert.equal(saved.conversations[0]!.messages.length, 0);

    database.exec(
      "DROP TRIGGER browser_checkpoint_insert; DROP TRIGGER browser_checkpoint_delete;",
    );
    await flush(1900);
    assert.deepEqual(
      readWorkspaceState(directory).conversations[0]!.messages,
      chat.messages,
    );

    store.data.drafts.invented = { content: "File draft", expectedContent: "" };
    store.schedulePersist();
    store.scheduleBrowserPersist();
    await flush(100);
    assert.equal(
      readWorkspaceState(directory).drafts.invented?.content,
      "File draft",
    );
  } finally {
    store.beginShutdown();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("desktop snapshots keep image bodies with their exact owner and record", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cod-state-"));
  const store = new ApplicationStateStore(directory);
  try {
    await store.load();
    const image = (name: string, value: string): ImageAttachment => ({
      name,
      mimeType: "image/png",
      data: value.repeat(20 * 1024 * 1024),
    });
    const draftImage = image("draft", "D");
    const conflictImage = image("conflict", "C");
    const messageImage = image("history", "H");
    const queueImage = image("queued", "Q");
    const active: WorkspaceState["panes"][number] = {
      id: "active",
      kind: "conversation",
      conversationId: "chat",
    };
    const offscreen: WorkspaceState["panes"][number] = {
      id: "offscreen",
      kind: "conversation",
      conversationId: "hidden-chat",
    };
    const conversation: ConversationState = {
      id: "chat",
      workspaceId: "work",
      paneId: active.id,
      nativeId: "native-id",
      provider: "codex",
      cwd: directory,
      status: "ready",
      messages: [
        {
          id: "m",
          text: "Visible message",
          role: "user",
          order: 0,
          images: [messageImage],
        },
      ],
      tools: [],
      pendingPermissions: [],
    };
    const workspace: WorkspaceState = {
      id: "work",
      name: "Invented attachments",
      folders: [],
      panes: [active, offscreen],
      activePaneId: active.id,
      activeGroupId: "group",
      groups: [
        {
          id: "group",
          paneIds: [active.id, offscreen.id],
          activePaneId: active.id,
        },
      ],
      groupLayout: { type: "leaf", paneId: "group" },
      chatDrafts: {
        [active.id]: {
          text: "saved",
          images: [draftImage],
          localDraft: { text: "conflict", images: [conflictImage] },
        },
      },
      closedTabs: [{ pane: { ...active, id: "closed" }, conversation }],
    };
    const state = store.data;
    state.workspaces.push(workspace);
    state.activeWorkspaceId = workspace.id;
    state.conversations.push(conversation, {
      ...conversation,
      id: "hidden-chat",
      paneId: offscreen.id,
      messages: [],
      queuedMessages: [
        {
          id: "q",
          status: "queued",
          text: "Hidden queue",
          images: [queueImage],
        },
      ],
    });
    state.closedWorkspaces = [
      { workspace, conversations: [conversation], terminals: [], browsers: [] },
    ];
    const ui = store.snapshot(true);
    const draft = ui.workspaces[0]!.chatDrafts![active.id]!;
    const projected = [
      draft.images![0]!,
      draft.localDraft!.images![0]!,
      ui.conversations[0]!.messages[0]!.images![0]!,
      ui.conversations[1]!.queuedMessages![0]!.images![0]!,
    ];
    assert.ok(JSON.stringify(ui).length < 10_000);
    assert.equal(ui.workspaces[0]!.closedTabs![0]!.conversation, undefined);
    assert.equal(ui.closedWorkspaces![0]!.workspace.chatDrafts, undefined);
    assert.equal(ui.closedWorkspaces![0]!.conversations.length, 0);
    const originals = [draftImage, conflictImage, messageImage, queueImage];
    for (const [index, attachment] of projected.entries()) {
      const read = attachment.read!;
      assert.equal(attachment.data, "");
      assert.equal(read.encodedLength, originals[index]!.data.length);
      assert.equal(
        store.readAttachment({ op: "conversation.attachment", ...read }),
        originals[index]!.data,
      );
      assert.throws(
        () =>
          store.readAttachment({
            op: "conversation.attachment",
            ...read,
            paneId: read.paneId === active.id ? offscreen.id : active.id,
          }),
        /Attachment is no longer available/,
      );
    }
    assert.equal(
      store.snapshot(true).workspaces[0]!.chatDrafts![active.id]!.images![0]!
        .read!.token,
      projected[0]!.read!.token,
    );
    assert.throws(
      () =>
        store.readAttachment({
          op: "conversation.attachment",
          ...projected[2]!.read!,
          message: "other",
        }),
      /Attachment is no longer available/,
    );
    workspace.chatDrafts![active.id]!.images = [];
    assert.throws(
      () =>
        store.readAttachment({
          op: "conversation.attachment",
          ...projected[0]!.read!,
        }),
      /Attachment is no longer available/,
    );
    assert.equal(
      store.snapshot().conversations[0]!.messages[0]!.images![0]!.data,
      messageImage.data,
    );
  } finally {
    store.beginShutdown();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Acknowledgement skips settled chats and commits only the affected conversation", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cod-state-"));
  const store = new ApplicationStateStore(directory);
  const restored = new ApplicationStateStore(directory);
  try {
    await store.load();
    const updatedAt = "2026-01-02T03:04:05.000Z";
    await store.change(() => {
      store.data.conversations.push(
        {
          id: "idle",
          workspaceId: "fixture",
          paneId: "idle-pane",
          nativeId: "invented-idle",
          provider: "codex",
          cwd: directory,
          status: "ready",
          messages: [],
          tools: [],
          pendingPermissions: [],
        },
        {
          id: "complete",
          workspaceId: "fixture",
          paneId: "complete-pane",
          nativeId: "invented-complete",
          provider: "codex",
          cwd: directory,
          status: "ready",
          taskStatus: "ready",
          taskStatusUpdatedAt: updatedAt,
          completionRevision: 2,
          acknowledgedCompletionRevision: 1,
          messages: [],
          tools: [],
          pendingPermissions: [],
        },
      );
    });
    const idle = store.conversation("idle");
    const complete = store.conversation("complete");
    let notifications = 0;
    store.onDidChange = () => notifications++;
    using database = openWorkspaceState(directory);
    database.exec(`
      CREATE TABLE acknowledgement_writes(kind TEXT, id TEXT);
      CREATE TRIGGER record_acknowledgement_write BEFORE INSERT ON records
      BEGIN INSERT INTO acknowledgement_writes VALUES (NEW.kind, NEW.id); END;
      CREATE TRIGGER reject_acknowledgement BEFORE INSERT ON records
      WHEN NEW.kind = 'conversation' AND NEW.id = 'complete'
      BEGIN SELECT RAISE(FAIL, 'Invented acknowledgement failure'); END;
    `);
    const writes = () =>
      database.prepare("SELECT kind, id FROM acknowledgement_writes").all();
    assert.deepEqual(await store.acknowledgeConversation(idle.id), {
      id: idle.id,
    });
    assert.equal(idle.taskStatusAcknowledgedAt, undefined);
    assert.equal(idle.acknowledgedCompletionRevision, undefined);
    assert.deepEqual(writes(), []);
    assert.equal(notifications, 0);

    assert.equal(conversationAttention(store.data, complete), "ready");
    await assert.rejects(
      store.acknowledgeConversation(complete.id),
      /Invented acknowledgement failure/,
    );
    assert.equal(complete.acknowledgedCompletionRevision, 1);
    assert.equal(complete.taskStatusAcknowledgedAt, undefined);
    assert.equal(conversationAttention(store.data, complete), "ready");
    assert.equal(notifications, 0);
    assert.deepEqual(writes(), []);

    database.exec("DROP TRIGGER reject_acknowledgement");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const completion = store.serialize(async () => {
      await gate;
      complete.completionRevision = 3;
      idle.messages.push({
        id: "pending",
        role: "assistant",
        text: "Not part of this write",
        order: 0,
      });
    });
    const acknowledged = store.acknowledgeConversation(complete.id);
    release();
    await completion;
    assert.deepEqual(await acknowledged, { id: complete.id });
    assert.equal(complete.acknowledgedCompletionRevision, 3);
    assert.equal(complete.taskStatusAcknowledgedAt, updatedAt);
    assert.equal(conversationAttention(store.data, complete), "");
    assert.equal(idle.messages.length, 1);
    assert.deepEqual(
      writes().map(({ kind, id }) => [kind, id]),
      [["conversation", complete.id]],
    );
    assert.equal(notifications, 1);
    await store.acknowledgeConversation(complete.id);
    assert.equal(writes().length, 1);
    assert.equal(notifications, 1);

    await restored.load();
    const saved = restored.conversation(complete.id);
    assert.equal(saved.acknowledgedCompletionRevision, 3);
    assert.equal(saved.taskStatusAcknowledgedAt, updatedAt);
    assert.equal(conversationAttention(restored.data, saved), "");
    assert.deepEqual(restored.conversation(idle.id).messages, []);
  } finally {
    await Promise.all([store.close(), restored.close()]);
    await rm(directory, { recursive: true, force: true });
  }
});

test("persisted terminals never replay output or claim their old process is alive", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cod-state-"));
  const store = new ApplicationStateStore(directory);
  const restored = new ApplicationStateStore(directory);
  try {
    await store.load();
    store.data.terminals.push({
      id: "terminal",
      workspaceId: "workspace",
      paneId: "pane",
      cwd: directory,
      status: "running",
      pid: 42,
      output: "private output",
      sequence: 3,
      cols: 80,
      rows: 24,
    });
    await store.persist();
    await restored.load();
    assert.equal(restored.data.terminals[0]!.pid, 0);
    assert.equal(restored.data.terminals[0]!.output, "");
    assert.equal(store.data.terminals[0]!.pid, 42);
  } finally {
    store.beginShutdown();
    await Promise.all([store.close(), restored.close()]);
    await rm(directory, { recursive: true, force: true });
  }
});

test("closed chat history is loaded on demand and survives archiving its workspace", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cod-state-"));
  const store = new ApplicationStateStore(directory);
  const restored = new ApplicationStateStore(directory);
  try {
    const pane = {
      id: "closed",
      kind: "conversation",
      conversationId: "chat",
    } as const;
    const conversation = {
      id: pane.conversationId,
      workspaceId: "workspace",
      paneId: pane.id,
      provider: "codex",
      nativeId: "saved-native-id",
      cwd: directory,
      status: "ready",
      messages: [
        { id: "message", role: "user", text: "retained history", order: 0 },
      ],
      tools: [],
      pendingPermissions: [],
    } as const;
    await store.load();
    await store.change(() => {
      store.data.activeWorkspaceId = "workspace";
      store.data.workspaces.push({
        id: "workspace",
        name: "Fixture",
        folders: [],
        panes: [{ id: "empty", kind: "document", draftChat: true }],
        activePaneId: "empty",
        groups: [{ id: "group", paneIds: ["empty"], activePaneId: "empty" }],
        groupLayout: { type: "leaf", paneId: "group" },
        activeGroupId: "group",
        closedTabs: [
          {
            pane,
            conversation: {
              ...conversation,
              messages: [...conversation.messages],
              tools: [],
              pendingPermissions: [],
            },
          },
        ],
      });
    });
    assert.equal(
      store.snapshot(true).workspaces[0]!.closedTabs![0]!.conversation,
      undefined,
    );
    assert.deepEqual(
      (await store.fullSnapshot()).workspaces[0]!.closedTabs![0]!.conversation,
      conversation,
    );
    await store.close();

    await restored.load();
    const workspace = restored.data.workspaces[0]!;
    assert.equal(workspace.closedTabs![0]!.conversation, undefined);
    await restored.change(async () => {
      restored.data.closedWorkspaces = [
        {
          workspace: await restored.workspaceWithClosedChats(workspace),
          browsers: [],
          conversations: [],
          terminals: [],
        },
      ];
      restored.data.workspaces = [];
      restored.data.activeWorkspaceId = null;
    });
    assert.deepEqual(
      (await restored.archivedWorkspace())!.workspace.closedTabs![0]!
        .conversation,
      conversation,
    );
    assert.equal(
      readWorkspaceState(directory).closedWorkspaces![0]!.workspace
        .closedTabs![0]!.conversation?.nativeId,
      conversation.nativeId,
    );
  } finally {
    await Promise.all([store.close(), restored.close()]);
    await rm(directory, { recursive: true, force: true });
  }
});

test("tab close commits recovery without rewriting or losing pending conversation history", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cod-state-"));
  const store = new ApplicationStateStore(directory);
  try {
    await store.load();
    const pane = { id: "file", kind: "document" } as const;
    await store.change(() => {
      store.data.activeWorkspaceId = "workspace";
      store.data.workspaces.push({
        id: "workspace",
        name: "Fixture",
        folders: [],
        panes: [
          pane,
          { id: "chat", kind: "conversation", conversationId: "chat" },
        ],
        activePaneId: pane.id,
        groups: [
          { id: "group", paneIds: [pane.id, "chat"], activePaneId: pane.id },
        ],
        groupLayout: { type: "leaf", paneId: "group" },
        activeGroupId: "group",
        chatDrafts: { chat: { text: "Invented retained draft" } },
      });
      store.data.conversations.push({
        id: "chat",
        nativeId: "invented-session",
        provider: "codex",
        status: "ready",
        workspaceId: "workspace",
        paneId: "chat",
        cwd: directory,
        messages: [
          { id: "old", role: "user", order: 0, text: "Earlier message" },
        ],
        tools: [],
        pendingPermissions: [],
      });
    });
    const workspace = store.workspace("workspace");
    const conversation = store.conversation("chat");
    const priorPane = {
      id: "closed-chat",
      kind: "conversation",
      conversationId: "saved-chat",
    } as const;
    await store.change(() => {
      workspace.closedTabs = [
        {
          pane: priorPane,
          conversation: {
            ...conversation,
            id: priorPane.conversationId,
            paneId: priorPane.id,
            nativeId: "earlier-native-session",
          },
        },
      ];
    });
    const close = () =>
      store.changeTabs(() => {
        workspace.closedTabs!.push({ pane, groupId: "group", index: 0 });
        workspace.panes = workspace.panes.filter(({ id }) => id !== pane.id);
        workspace.activePaneId = "chat";
        workspace.groups[0]!.paneIds = ["chat"];
        workspace.groups[0]!.activePaneId = "chat";
      });
    using database = openWorkspaceState(directory);
    database.exec(`
      CREATE TRIGGER reject_conversation_write BEFORE INSERT ON records
      WHEN NEW.kind IN ('conversation', 'closed-chat') BEGIN SELECT RAISE(FAIL, 'Unrelated conversation rewrite'); END;
      CREATE TRIGGER reject_close BEFORE INSERT ON records
      WHEN NEW.kind = 'closed-tab' BEGIN SELECT RAISE(FAIL, 'Invented failed tab write'); END;
    `);
    await assert.rejects(close(), /Invented failed tab write/);
    assert.equal(workspace.activePaneId, pane.id);
    assert.deepEqual(
      workspace.closedTabs?.map(({ pane }) => pane.id),
      [priorPane.id],
    );
    assert.equal(
      readWorkspaceState(directory).workspaces[0]!.activePaneId,
      pane.id,
    );
    database.exec("DROP TRIGGER reject_close;");

    conversation.messages.push({
      id: "arriving",
      role: "assistant",
      order: 1,
      text: "Arrived during work",
    });
    store.scheduleConversationCheckpoint(conversation.id);
    await close();
    const saved = readWorkspaceState(directory);
    assert.deepEqual(
      saved.workspaces[0]!.panes.map(({ id }) => id),
      ["chat"],
    );
    assert.equal(saved.workspaces[0]!.closedTabs?.at(-1)?.pane.id, pane.id);
    assert.equal(
      (await store.closedTab(workspace.id, workspace.closedTabs![0]!))
        .conversation?.nativeId,
      "earlier-native-session",
    );
    assert.equal(
      saved.workspaces[0]!.chatDrafts?.chat?.text,
      "Invented retained draft",
    );
    assert.equal(saved.conversations[0]!.nativeId, conversation.nativeId);
    assert.equal(saved.conversations[0]!.messages.length, 1);
    database.exec("DROP TRIGGER reject_conversation_write;");
    await store.serialize(() => store.persist("conversation"));
    assert.deepEqual(
      readWorkspaceState(directory).conversations[0]!.messages,
      conversation.messages,
    );
  } finally {
    store.beginShutdown();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
