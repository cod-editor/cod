import { fileScope, recoveryExamples } from "./examples";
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
} from "../../../src/ui-kit";
import { previewFrame, sampleSelect } from "./frame";

const stage = previewFrame("Cod design system");
stage.classList.add("gallery");
const navigation = document.createElement("nav");
navigation.setAttribute("aria-label", "Design system");
const catalog = document.createElement("div");
catalog.className = "catalog";
stage.before(catalog);
catalog.append(navigation, stage);

function link(id: string, label: string) {
  const anchor = document.createElement("a");
  anchor.href = "#" + id;
  anchor.textContent = label;
  return anchor;
}

function section(
  id: string,
  title: string,
  guidance: string,
  ...controls: Node[]
) {
  const row = document.createElement("section");
  row.id = id;
  const heading = document.createElement("h2");
  heading.tabIndex = -1;
  heading.textContent = title;
  const intro = document.createElement("p");
  intro.textContent = guidance;
  row.append(heading, intro, ...controls);
  navigation.append(link(id, title));
  stage.append(row);
}

const layout = segmentedControl(
  "Review layout",
  [
    ["inline", "Inline"],
    ["split", "Split"],
  ],
  "inline",
);
section(
  "segmented-control",
  "Segmented control",
  "Offer a few choices that take effect immediately. Set the group width and give each option the same space. Click a label or press Tab to enter at the selected option, then use the arrow keys.",
  fileScope(),
  layout,
);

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
  "Say what changed, what’s safe and what to do next. Edit the samples, then try each action. These examples use temporary data and never send a message or change a file.",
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
  "Use a verb for an action. Reserve primary emphasis for the main decision. Activate with Enter or Space. Disabled actions stay out of the tab order.",
  toolbar(save, reset, more, disabled),
  actionStatus,
);

const modelNames = [
  "Fixture model",
  "Fixture model with a deliberately long readable name",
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
section(
  "choices",
  "Compact choices",
  "Keep a frequently used choice close to its task. Open with Enter, move with arrows and press Escape to return without choosing.",
  choices,
);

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
section(
  "select",
  "Select",
  "Use a native select for one value from a longer list. Try the arrow keys, a long option and a narrow layout.",
  toolbar(field, readOnlySelect.field),
);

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
  "Use one stable label for an independent setting. Press Space to toggle it. Reset restores the default and returns focus to the switch.",
  switchRow("Wrap long lines"),
  switchRow("Run new sessions detached", true),
  switchRow("Read-only preference", false, true),
);

const open = uiButton("Open example dialog");
open.onclick = () => {
  const dialog = dialogSurface("Example dialog");
  const { body, actions } = dialogRegions(dialog, "Example dialog");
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
  cancel.onclick = done.onclick = () => dialog.close();
  actions.append(actionRow(cancel, done));
  dialog.onclose = () => {
    dialog.remove();
    open.focus();
  };
  document.body.append(dialog);
  dialog.showModal();
};
section(
  "dialog",
  "Dialog",
  "Use a dialog for a decision that needs its own focus. Tab stays inside. Escape closes the dialog and restores focus to its opener.",
  open,
);

const guide = document.createElement("ul");
for (const [task, id, label] of [
  [
    "Filter a list by one of a few options",
    "segmented-control",
    "Segmented control",
  ],
  ["Turn wrapping on or off", "switch", "Switch"],
  ["Choose one item from a long list", "select", "Select"],
  ["Save a draft", "buttons", "Buttons"],
  ["Recover after a failed save", "warnings-and-errors", "Warnings and errors"],
]) {
  const item = document.createElement("li");
  item.append(task + " · ", link(id, label));
  guide.append(item);
}
section(
  "choosing-a-control",
  "Choosing a control",
  "Start with what the user wants to do. Keep the existing interaction when it already fits.",
  guide,
);

const colors = document.createElement("dl");
for (const role of [
  "surface-base",
  "surface-raised",
  "border-default",
  "element-selected",
  "text-primary",
  "text-muted",
  "text-accent",
  "text-warning",
  "text-error",
  "text-success",
  "focus",
]) {
  const name = document.createElement("dt");
  const value = document.createElement("dd");
  name.textContent = "--" + role;
  value.textContent = getComputedStyle(document.documentElement)
    .getPropertyValue(name.textContent)
    .trim();
  name.style.setProperty("--swatch", value.textContent);
  colors.append(name, value);
}
section(
  "color-roles",
  "Color roles",
  "Use the shared roles from src/ui-kit/theme.css. Pair status colors with words. Focus marks where the next key goes, even when a different item is selected.",
  colors,
);

function showPage() {
  const id = location.hash.slice(1);
  const target =
    Array.from(stage.children).find((child) => child.id === id) ??
    stage.firstElementChild!;
  for (const page of stage.children)
    (page as HTMLElement).hidden = page !== target;
  for (const anchor of navigation.querySelectorAll("a")) {
    if (anchor.hash === "#" + target.id)
      anchor.setAttribute("aria-current", "page");
    else anchor.removeAttribute("aria-current");
  }
  return target;
}
showPage();
window.addEventListener("hashchange", () =>
  showPage().querySelector("h2")!.focus({ preventScroll: true }),
);
