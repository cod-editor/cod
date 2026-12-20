import type { ReviewFilesSource } from "../../../src/ui/files";
import checks from "./checks";
import {
  actionRow,
  choiceTrigger,
  dialogRegions,
  dialogSurface,
  settingEntry,
  segmentedControl,
  setChoiceTriggerCaption,
  toolbar,
  uiButton,
  uiSwitch,
  icon,
  menu,
  iconButton,
  numberStepper,
  notice,
  actionTooltip,
} from "../../../src/ui-kit";
import { createSearchList } from "../../../src/ui/search-list";
import { formField } from "../../../src/ui/form-field";
import { bindDialogDismissal } from "../../../src/ui/dialogs";
import { actionButton } from "../../../src/ui/action-feedback";
import { FileTree, changedFolderStatuses } from "../../../src/ui/files";
import { createNavigationHandle } from "../../../src/ui/navigation-widths";
import {
  highlightedEditor,
  updateHighlightedEditor,
} from "../../../src/editor-highlight";
import { fileScope, recoveryExamples } from "./examples";
import { sampleSelect } from "./frame";
import { el, box, story, section, api, inputFor } from "./guide";
export function addStories() {
  const layout = segmentedControl(
    "Review layout",
    [
      ["inline", "Inline"],
      ["split", "Split"],
    ],
    "inline",
  );
  section("segmented-control", "Segmented control", fileScope(), layout);

  const resetExamples = uiButton("Reset examples", "quiet");
  let examples = recoveryExamples();
  resetExamples.onclick = () => {
    const next = recoveryExamples();
    examples.replaceWith(next);
    examples = next;
  };
  section(
    "warnings-and-errors",
    "Warnings and errors",
    examples,
    resetExamples,
  );

  const save = uiButton("Save", "primary", icon("check"));
  const reset = uiButton("Reset");
  const more = uiButton("More actions", "quiet");
  const disabled = uiButton("Unavailable");
  disabled.disabled = true;
  const actionStatus = document.createElement("output");
  save.onclick = () => {
    actionStatus.textContent = "Saved";
  };
  reset.onclick = () => {
    actionStatus.textContent = "";
  };
  more.onclick = () =>
    menu(more, [
      { label: "Save", run: () => save.click() },
      { label: "Reset", run: () => reset.click() },
      { label: "Unavailable", disabled: true, run: () => undefined },
    ]);
  section(
    "buttons",
    "Buttons",
    toolbar(save, reset, more, disabled),
    actionStatus,
  );

  const modelNames = [
    "Atlas",
    "Atlas · Extended reasoning preview",
    "Unavailable model",
  ];
  const model = choiceTrigger(modelNames[1]);
  model.setAttribute("aria-label", "Model");
  const effort = choiceTrigger("Medium");
  effort.setAttribute("aria-label", "Reasoning effort");
  for (const [trigger, options] of [
    [model, modelNames],
    [effort, ["Low", "Medium", "High"]],
  ] as const)
    trigger.onclick = () =>
      menu(
        trigger,
        options.map((label) => ({
          label,
          selected: trigger.title === label,
          disabled: label === "Unavailable model",
          run: () => setChoiceTriggerCaption(trigger, label),
        })),
      );
  const choices = toolbar(model, effort);
  choices.classList.add("preview-choice-row");
  section("choices", "Compact choices", choices);

  const { select, field } = sampleSelect("Cursor shape", [
    ["block", "Block"],
    ["bar", "Bar"],
    ["underline", "An invented long option that wraps at narrow widths"],
    ["unavailable", "Unavailable"],
  ]);
  select.options[3].disabled = true;
  const readOnlySelect = sampleSelect("Unavailable select", [
    ["disabled", "Unavailable"],
  ]);
  readOnlySelect.select.disabled = true;
  section("select", "Select", toolbar(field, readOnlySelect.field));

  function switchRow(label: string, initial = false, disabled = false) {
    const input = uiSwitch();
    input.checked = initial;
    input.disabled = disabled;
    const { row, reset } = settingEntry(label, input);
    const refresh = () => {
      const hidden = disabled || input.checked === initial;
      reset.style.visibility = hidden ? "hidden" : "visible";
      reset.disabled = hidden;
    };
    input.onchange = refresh;
    reset.onclick = () => {
      input.checked = initial;
      input.focus();
      refresh();
    };
    refresh();
    return row;
  }

  section(
    "switch",
    "Switch",
    switchRow("Wrap long lines"),
    switchRow("Run new sessions detached", true),
    switchRow("Read-only preference", false, true),
  );

  const open = uiButton("Preferences");
  open.onclick = () => {
    const dialog = dialogSurface("Editor preferences");
    const { body, actions } = dialogRegions(dialog, "Editor preferences");
    for (const name of [
      "Wrap long lines",
      "Show recent activity",
      "Show file extensions",
      "Run new sessions detached",
      "Use browser suggestions",
      "Follow available system appearance",
    ])
      body.append(switchRow(name));
    const cancel = uiButton("Cancel", "quiet");
    const done = uiButton("Done", "primary");
    cancel.onclick = bindDialogDismissal(dialog, () => open.focus());
    done.onclick = () => {
      dialog.close();
      open.focus();
    };
    actions.append(actionRow(cancel, done));
    document.body.append(dialog);
    dialog.showModal();
  };
  section("dialog", "Dialog", open);

  const name = inputFor("text", "File name", "retry.ts"),
    note = inputFor("textarea", "Description", "Retry a failed request."),
    confirm = uiButton("Rename", "primary"),
    msg = el("output");
  confirm.onclick = () => {
    msg.textContent = name.value.trim()
      ? "Renamed in this example."
      : "Enter a file name.";
    if (!name.value.trim()) name.focus();
  };
  name.onkeydown = (e) => {
    if (e.key === "Enter") confirm.click();
  };
  story(
    "fields",
    "Text fields",
    "Edit a name or write a longer description.",
    box(
      "form",
      formField("File name", name),
      formField("Description", note),
      actionRow(msg, confirm),
    ),
    "Clear the name and try Rename. Keep the description intact and put focus back in the invalid field. Keep a visible label when the field contains text.",
    "Enter submits the name. Enter in the description inserts a line.",
    'const input = textField("text")\nformField("File name", input)',
  );
  const num = inputFor("number", "Editor font size", "16");
  num.min = "12";
  num.max = "22";
  const sample = el("code", "const retries = 3"),
    step = numberStepper(num);
  function refreshSize() {
    if (num.validity.valid && num.value)
      sample.style.fontSize = num.value + "px";
  }
  num.oninput = refreshSize;
  refreshSize();
  story(
    "stepper",
    "Number stepper",
    "Set an exact value or adjust it one step at a time.",
    box(
      "form",
      toolbar(el("span", "Editor font size"), step.element, el("span", "px")),
      sample,
    ),
    "Try 12 and 22. The corresponding button becomes unavailable at the limit. The sample keeps the last valid size.",
    "↑ and ↓ step through values. Tab reaches each available button.",
    'const size = textField("number")\nsize.min = "12"\nsize.max = "22"\nnumberStepper(size)',
  );
  const query = inputFor("search", "Find a file"),
    results = box("matches"),
    picked = el("output", "Choose a file"),
    empty = el("p", "No matches. Clear the search to see all files.");
  const search = createSearchList(query, results);
  for (const file of ["client.ts", "retry.ts", "retry.test.ts", "README.md"]) {
    const b = uiButton(file, "quiet", icon("file"));
    b.onclick = () => {
      picked.textContent = "Opened " + file;
      search.select(b);
      query.focus();
    };
    results.append(b);
  }
  function refresh() {
    for (const b of results.querySelectorAll("button"))
      b.hidden = !b.textContent
        .toLowerCase()
        .includes(query.value.toLowerCase());
    search.update();
    empty.hidden = !!search.selected();
  }
  query.oninput = refresh;
  query.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      query.value = "";
      refresh();
    }
  });
  refresh();
  story(
    "picker",
    "Search picker",
    "Find a result without moving focus out of the search field.",
    box("form", formField("Find a file", query), results, empty, picked),
    "Type “retry”, move to the test file and open it. Try a query with no results and clear it. This embedded example keeps the picker open.",
    "↑ and ↓ move the highlight. Enter opens the result. Escape clears this example.",
    "const list = createSearchList(input, results)\n// After filtering the rows\nlist.update()",
  );
  const overflow = uiButton("More actions", "default", icon("more")),
    out = el("output", "No action yet");
  overflow.onclick = () =>
    menu(
      overflow,
      ["Copy path", "Reveal in tree", "Rename"].map((label) => ({
        label,
        disabled: label === "Rename",
        run: () => (out.textContent = "Selected “" + label + "” in the sample"),
      })),
    );
  story(
    "menus",
    "Menus",
    "Keep occasional commands within reach.",
    box("center", overflow, out),
    "Open the menu and cancel. Check the focus on the trigger. Keep the primary action visible on the surface.",
    "Enter opens the menu. ↑ and ↓ move between commands. Escape dismisses it.",
    'menu(trigger, [{ label: "Copy path", run: copyPath }])',
  );
  const paths = ["retry.ts", "client.ts", "requests.integration.test.ts"];
  let pos = 0;
  const path = el("strong"),
    count = el("span");
  function move(delta: number) {
    pos = (pos + delta + paths.length) % paths.length;
    count.textContent = pos + 1 + " / 3";
    path.title = path.textContent = paths[pos];
  }
  const back = iconButton("back", "Previous file", () => move(-1)),
    forward = iconButton("forward", "Next file", () => move(1));
  actionTooltip(back, "Previous file");
  actionTooltip(forward, "Next file");
  move(0);
  story(
    "tools",
    "Toolbars",
    "Keep navigation steady as the file name changes.",
    toolbar(back, count, forward, path),
    "Move to the longest file name. Keep icon positions fixed and let the name absorb width changes. Hover over an arrow for its label.",
    "Tab moves between actions. Space or Enter runs the command.",
    "toolbar(previous, position, next, name)",
  );
  const asyncStatus = el("output", "First attempt will fail."),
    surface = box("form");
  surface.dataset.paneId = "sample";
  let tries = 0;
  const run = actionButton("Connect", async () => {
    asyncStatus.textContent = "Connecting…";
    await new Promise((r) => setTimeout(r, 850));
    if (++tries % 2) {
      run.textContent = "Retry";
      asyncStatus.textContent = "";
      throw Error("Connection interrupted. Your draft is safe.");
    }
    asyncStatus.textContent = "Connected. Try again to repeat.";
    run.textContent = "Connect";
  });
  surface.append(toolbar(run, asyncStatus));
  story(
    "pending",
    "Progress and retry",
    "Try a slow action, a failure and a successful retry.",
    surface,
    "Press twice quickly. Only one attempt should run. Retry removes the error and lets you continue. This connection is simulated.",
    "Enter starts the action. While it runs the button is disabled.",
    'actionButton("Connect", connect)',
  );
  const panel = el("aside"),
    selection = el("output"),
    split = box("split-demo", panel, selection);
  panel.id = "tree-panel";
  const handle = createNavigationHandle(
    panel,
    "Resize files",
    () => split.clientWidth - 65,
    () => (w) => handle.apply(w),
  );
  handle.apply(285);
  new ResizeObserver(() => handle.apply()).observe(split);
  const tree = new FileTree(panel, async () => {
      throw Error("Sample tree uses in-memory files only");
    }),
    root = "/atlas";
  const changes = new Map([
    ["/atlas/src/http/retry.ts", "M"],
    ["/atlas/src/http/client.ts", "A"],
    ["/atlas/src/http/legacy.ts", "D"],
    ["/atlas/tests/http/retry.integration.test.ts", "M"],
    ["/atlas/README.md", "M"],
  ]);
  const source: ReviewFilesSource = {
    key: "example",
    root,
    changes,
    changedFolders: changedFolderStatuses(changes),
    changedOnly: true,
    comments: new Map(),
    list: async (dir) => {
      const names = new Map<
        string,
        { name: string; path: string; kind: "file" | "directory" }
      >();
      for (const path of changes.keys())
        if (path.startsWith(dir + "/")) {
          const parts = path.slice(dir.length + 1).split("/"),
            name = parts[0];
          names.set(name, {
            name,
            path: dir + "/" + name,
            kind: parts.length > 1 ? "directory" : "file",
          });
        }
      return [...names.values()];
    },
    select(file) {
      selection.textContent = file.slice(root.length + 1);
      tree.update(undefined, { ...source, selected: file });
    },
  };
  story(
    "tree",
    "File tree",
    "Explore changed files and resize the tree using its right edge.",
    split,
    "Try the long test name. The tree stops at 160 px. Guide columns stay 16 px apart. Deep paths share the last available column so names and badges stay visible. M, A and D mark modified, added and deleted files. The list uses an invented Review snapshot.",
    "↑ and ↓ move between rows. → expands a folder. Enter opens a file. On the separator use ←, →, Home or End.",
    "const tree = new FileTree(panel, invoke)\ntree.update(undefined, reviewFiles)",
  );
  source.select("/atlas/src/http/retry.ts");
  const editor = el("textarea", "", "file-editor");
  editor.ariaLabel = "Edit retry.ts";
  editor.spellcheck = false;
  editor.value =
    "// Try editing this function.\nexport function delay(attempt: number) {\n  const base = 250\n  return base * 2 ** attempt\n}\n";
  const view = highlightedEditor(editor);
  story(
    "editor",
    "Code editor",
    "Type and select text in Cod’s highlighted editor.",
    box("editor-demo", view),
    "Drag across several lines and copy. The gutter stays outside the selection. The example uses TypeScript highlighting and a sample changed line. Edits live only on this page.",
    "Use Shift with arrows to select. Type to replace the selection. Undo restores it.",
    'const view = highlightedEditor(textarea)\nupdateHighlightedEditor(view, "retry.ts", [3])',
  );
  updateHighlightedEditor(view, "retry.ts", [3]);
  const tabs = box("tabs"),
    tabbody = el("div", "", "tab-body");
  function showTab(b: HTMLButtonElement) {
    for (const item of tabs.querySelectorAll("button"))
      item.ariaSelected = String(item === b);
    tabbody.textContent = b.dataset.content!;
  }
  for (const [title, kind, content] of [
    ["retry.ts", "file", "export const retries = 3"],
    ["Retry policy", "review", "Review the retry limit before release."],
    ["Tests", "terminal", "✓ 12 tests passed"],
  ]) {
    const b = el("button", "", "tab-select");
    b.append(icon(kind), el("span", title, "tab-label"));
    b.dataset.content = content;
    b.role = "tab";
    b.onclick = () => showTab(b);
    tabs.append(box("tab", b));
  }
  tabs.role = "tablist";
  tabs.ariaLabel = "Open work";
  showTab(tabs.querySelector("button")!);
  story(
    "tabs",
    "Tabs",
    "Return to an open file, review or terminal.",
    box("wide", box("tab-bar", tabs), tabbody),
    "Keep the most useful part of a title visible. This example uses Cod’s tab styles with local switching. The desktop owns dragging, closing and native views.",
    "Tab focuses a title. Enter selects it. Moving focus alone preserves the current content.",
    "// Desktop tab layout and selection\nsrc/ui/pane-layout.ts\nsrc/styles.css  ·  .tab-select",
  );
  const draft = inputFor(
      "textarea",
      "Draft",
      "Check the timeout before release.",
    ),
    prompt = uiButton("Discard…");
  function ask() {
    const d = dialogSurface("Discard draft?"),
      { body, actions } = dialogRegions(d, "Discard draft?"),
      cancel = uiButton("Cancel"),
      discard = uiButton("Discard", "primary");
    body.append("This will clear the sample draft.");
    actions.append(actionRow(cancel, discard));
    document.body.append(d);
    const start = draft.selectionStart,
      end = draft.selectionEnd;
    cancel.onclick = bindDialogDismissal(d, () => {
      draft.focus();
      draft.setSelectionRange(start, end);
    });
    discard.onclick = () => {
      d.close();
      draft.value = "";
      draft.focus();
    };
    d.showModal();
    cancel.focus();
  }
  prompt.onclick = ask;
  story(
    "focus",
    "Focus and cancellation",
    "Return to the same selection after cancelling a decision.",
    box("form", formField("Draft", draft), actionRow(prompt)),
    "Select “timeout”, open Discard and cancel. Type one character. It should replace only the selected word. This example clears a temporary draft on confirmation.",
    "Tab to Discard. Enter opens the dialog with Cancel focused. Escape restores the draft selection.",
    "cancel.onclick = bindDialogDismissal(dialog, restoreSelection)",
  );
  const comment = inputFor(
      "textarea",
      "Review comment",
      "Check the retry delay.",
    ),
    approval = uiButton("Approve", "primary"),
    warning = notice(
      "Files changed since this round began. Approval applies to the revision shown here.",
      "warning",
    ),
    approvestatus = el("output");
  approval.onclick = () => {
    approvestatus.textContent =
      "Approved the displayed revision in this example.";
    approval.disabled = true;
  };
  const replay = uiButton("Reset", "quiet");
  replay.onclick = () => {
    approval.disabled = false;
    change.disabled = false;
    warning.element.hidden = true;
    comment.value = "Check the retry delay.";
    approvestatus.textContent = "";
    change.focus();
  };
  const change = uiButton("Change working file");
  change.onclick = () => {
    warning.element.hidden = false;
    change.disabled = true;
    comment.focus();
  };
  warning.element.hidden = true;
  story(
    "review",
    "Non-blocking warnings",
    "See what happens when the working file changes during review.",
    box(
      "form",
      toolbar(el("strong", "retry.ts"), change, replay),
      warning.element,
      el("code", "const delay = 250"),
      formField("Comment", comment),
      actionRow(approvestatus, approval),
    ),
    "Change the working file. The draft stays available and you can approve the displayed revision. This simulation never sends feedback.",
    "Tab moves through the available actions. Enter activates Approve.",
    'notice(message, "warning")\nuiButton("Approve", "primary")',
  );
  const tone = segmentedControl(
    "Notice tone",
    [
      ["info", "Info"],
      ["warning", "Warning"],
      ["error", "Error"],
    ],
    "info",
  );
  const messages: Record<string, string> = {
    info: "Saving draft…",
    warning: "Another window changed this draft. Choose which version to keep.",
    error: "Couldn’t save the draft. Your text is still here.",
  };
  const signal = notice(messages.info, "info");
  tone.onchange = () => {
    const value = tone.querySelector<HTMLInputElement>(":checked")!.value;
    signal.element.dataset.tone = value;
    signal.message.textContent = messages[value];
  };
  api.notices = "notice";
  checks.notices = [
    "Switch between all three states.",
    "Read just the words. Can you tell whether work is still in progress, needs a decision, or failed?",
  ];
  story(
    "notices",
    "Notices",
    "Tell people what happened next to the affected work.",
    box("form", tone, signal.element),
    "Progress calls for patience. A conflict calls for a decision. A failure calls for a way to recover. Pick the tone by what the person needs to do next.",
    "Use ← and → to compare the three messages. The notice itself takes no focus.",
    'notice("Saving draft…", "info")',
  );
  const choice = segmentedControl(
    "Emphasis",
    [
      ["one", "One primary"],
      ["both", "Both primary"],
      ["none", "Neither"],
    ],
    "one",
  );
  const openFile = uiButton("Open File"),
    approve = uiButton("Approve", "primary"),
    result = el("output", "Choose an action to see its role.");
  openFile.onclick = () =>
    (result.textContent =
      "Open File helps you inspect the working copy. You can continue reviewing.");
  approve.onclick = () =>
    (result.textContent =
      "Approve concludes the review. This example sends nothing.");
  choice.onchange = () => {
    const v = choice.querySelector<HTMLInputElement>(":checked")!.value;
    openFile.classList.toggle("primary", v === "both");
    approve.classList.toggle("primary", v !== "none");
  };
  api.emphasis = "uiButton toolbar";
  checks.emphasis = [
    "Look away, then glance back. Which action do you notice first?",
    "Try both highlighted. Can you still tell which action concludes the task?",
    "Try neither. Is there a good reason to steer attention in this context?",
  ];
  story(
    "emphasis",
    "Action emphasis",
    "Which action deserves attention in a review?",
    box("center", choice, toolbar(openFile, approve), result),
    "Give emphasis to the main decision when it helps someone finish a task. Two strong buttons compete. Equal weight makes sense for peers such as Previous and Next. In a review with unresolved concerns, avoid nudging someone to approve prematurely.",
    "Use ← and → to compare emphasis. Tab to an action and press Enter to explore its role.",
    'toolbar(uiButton("Open File"), uiButton("Approve", "primary"))',
  );
}
