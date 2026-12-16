import {
  notice,
  segmentedControl,
  textField,
  uiButton,
} from "../../../src/ui-kit";

export function fileScope() {
  const box = document.createElement("div");
  box.className = "ui-stack";
  const label = document.createElement("label");
  const width = document.createElement("input");
  width.type = "range";
  width.setAttribute("aria-label", "Group width");
  width.min = "160";
  width.max = "480";
  width.step = "10";
  width.value = "240";
  const size = document.createElement("output");
  label.append("Width ", width, " ", size);
  const scope = segmentedControl(
    "Review files",
    [
      ["changed", "Changed"],
      ["all", "All files"],
    ],
    "changed",
  );
  scope.style.maxWidth = "100%";
  const selection = document.createElement("output");
  const update = () => {
    scope.style.width = width.value + "px";

    selection.textContent =
      scope.querySelector<HTMLInputElement>(":checked")!.value === "all"
        ? "Files shown · README.md, notes.md"
        : "Files shown · notes.md";
  };
  new ResizeObserver(
    () => (size.textContent = scope.offsetWidth + " px"),
  ).observe(scope);
  width.oninput = scope.onchange = update;
  update();
  box.append(label, scope, selection);
  return box;
}

export function recoveryExamples() {
  const examples = document.createElement("div");
  examples.className = "recovery-examples";
  const review = textField("textarea");
  review.setAttribute("aria-label", "Review comment");
  review.value = "Check the deadline.";
  const open = uiButton("Open File", "quiet");
  const file = textField("textarea");
  file.setAttribute("aria-label", "Working file");
  file.value = "Wednesday";
  file.hidden = true;
  open.onclick = () => {
    file.hidden = false;
    file.focus();
  };
  const changed = notice(
    "Files changed since this round began. Approval applies only to the revision shown here.",
    "warning",
  );
  const retry = uiButton("Retry save");
  const draft = textField("textarea");
  draft.setAttribute("aria-label", "Message");
  draft.value = "Please check the deadline.";
  const failed = notice(
    "Couldn’t confirm the draft was saved. Keep Cod open and retry before sending.",
    "error",
    retry,
  );
  retry.onclick = () => {
    draft.focus();
    saved.textContent = "Saved draft · " + draft.value;
    failed.element.hidden = true;
  };
  const saved = document.createElement("output");
  saved.setAttribute("aria-label", "Saved draft");
  const query = textField("search");
  query.setAttribute("aria-label", "Search workspaces");
  query.value = "notes";
  const reconnect = uiButton("Reconnect");
  reconnect.setAttribute("aria-label", "Reconnect to sample-linux");
  const offline = notice("sample-linux is disconnected.", "warning", reconnect);
  reconnect.onclick = () => {
    query.focus();
    reconnect.hidden = true;
    offline.element.dataset.tone = "info";
    offline.message.textContent = "Connected to sample-linux.";
  };
  function example(title: string, hint: string, ...content: HTMLElement[]) {
    const card = document.createElement("section");
    const heading = document.createElement("h3");
    heading.textContent = title;
    card.className = "ui-stack";
    const guide = document.createElement("p");
    guide.textContent = hint;
    card.append(heading, guide, ...content);
    examples.append(card);
  }
  example(
    "Changed review file",
    "The review shows Monday. Open notes.md to see the working file. Your comment stays here.",
    changed.element,
    review,
    open,
    file,
  );
  example(
    "Failed draft save",
    "Retry saves the current text and returns focus to the message.",
    draft,
    failed.element,
    saved,
  );
  example(
    "Disconnected workspace",
    "Reconnect keeps your Overview search and returns focus to it.",
    query,
    offline.element,
  );
  return examples;
}
