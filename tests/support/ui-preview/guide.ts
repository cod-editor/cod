import { textField } from "../../../src/ui-kit";
import checks from "./checks";
import info from "./info";
declare const BOOK_DATA: {
  docs: Record<string, string[][]>;
  sources: Record<string, [string, number, string]>;
  rev: string;
};
export const { docs, sources, rev } = BOOK_DATA;

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  txt = "",
  cls = "",
) {
  const e = document.createElement(tag);
  e.className = cls;
  e.textContent = txt;
  return e;
}
export const box = (cls: string, ...nodes: Node[]) => {
  const e = el("div", "", cls);
  e.append(...nodes);
  return e;
};
export function link(id: string, label: string) {
  const a = el("a", label);
  a.href = "#" + id;
  return a;
}
export const pages = new Map<
    string,
    { title: string; section: HTMLElement; status?: HTMLElement }
  >(),
  home = "start";
export function page(
  id: string,
  title: string,
  intro: string,
  ...nodes: Node[]
) {
  const section = el("section"),
    heading = el("h2", title);
  section.hidden = true;
  section.id = id;
  heading.tabIndex = -1;
  section.append(el("div", "", "group"), heading, el("p", intro), ...nodes);
  pages.set(id, { title, section });
  return section;
}
export function details(label: string, ...nodes: Node[]) {
  const e = el("details");
  e.append(el("summary", label), ...nodes);
  return e;
}
export const api: Record<string, string> = {
  "segmented-control": "segmentedControl",
  buttons: "uiButton iconButton menu",
  choices: "choiceTrigger setChoiceTriggerCaption menu",
  select: "selectField",
  switch: "uiSwitch settingEntry",
  dialog: "dialogSurface dialogRegions bindDialogDismissal actionRow",
  "warnings-and-errors": "notice",
  fields: "textField formField",
  stepper: "numberStepper",
  picker: "createSearchList pickerShortcuts shortcutHint",
  tree: "FileTree createNavigationHandle",
  editor: "highlightedEditor updateHighlightedEditor",
  tools: "toolbar iconButton actionTooltip",
  pending: "actionButton runAction",
  tabs: "",
  menus: "menu",
  focus: "bindDialogDismissal",
  icons: "icon iconButton",
  review: "segmentedControl notice",
};
export function implementation(parent: HTMLElement, id: string, code: string) {
  const spec = api[id].split(" ").filter(Boolean),
    block = el("div", "", "dev");
  block.append(el("h3", "Implementation"), el("pre", code));
  for (const name of spec) {
    const [path, line, source] = sources[name];
    block.append(
      details(
        name,
        Object.assign(el("a", path + " · line " + line, "path"), {
          href:
            "https://github.com/cod-editor/cod/blob/" +
            rev +
            "/" +
            path +
            "#L" +
            line,
          target: "_blank",
          rel: "noopener",
        }),
        el("pre", source),
      ),
    );
  }
  parent.append(block);
}
function keys(s: string) {
  const p = el("p");
  for (const v of s
    .split(
      /\b(Tab|Enter|Space|Escape|Home|End|Shift|Backspace)\b|(?=[←→↑↓])|(?<=[←→↑↓])/,
    )
    .filter(Boolean))
    p.append(
      /^(Tab|Enter|Space|Escape|Home|End|Shift|Backspace|←|→|↑|↓)$/.test(v)
        ? el("kbd", v)
        : v,
    );
  return p;
}
export function section(id: string, title: string, ...nodes: HTMLElement[]) {
  const [desc, rule, k, code] = info[id];
  const head = box("live-head", el("span", "Live example")),
    example = box("example"),
    status = el("span", "Try a control to see where focus goes.");
  const card = box(
    "live",
    head,
    example,
    box("trail", el("strong", "Interactions"), status),
  );
  if (id === "segmented-control") head.append(nodes[0].querySelector("label")!);
  if (id === "warnings-and-errors") head.append(nodes.pop()!);
  example.append(...nodes);
  const p = page(
    id,
    title,
    desc,
    card,
    el("h3", "Usage"),
    el("p", rule),
    el("h3", "Keyboard"),
    keys(k),
  );
  const list = el("ol");
  for (const check of checks[id]) list.append(el("li", check));
  const steps = details("What to check", list);
  steps.className = "steps";
  card.after(steps);
  pages.get(id)!.status = status;
  implementation(p, id, code);
  return p;
}
export function story(
  id: string,
  title: string,
  desc: string,
  node: HTMLElement,
  usage: string,
  k: string,
  code: string,
) {
  info[id] = [desc, usage, k, code];
  return section(id, title, node);
}
export function inputFor(
  type: "textarea",
  label: string,
  value?: string,
): HTMLTextAreaElement;
export function inputFor(
  type: "text" | "search" | "number",
  label: string,
  value?: string,
): HTMLInputElement;
export function inputFor(
  type: "text" | "search" | "number" | "textarea",
  label: string,
  value = "",
) {
  const e = type === "textarea" ? textField("textarea") : textField(type);
  e.ariaLabel = label;
  e.value = value;
  return e;
}
export function prose(
  id: string,
  title: string,
  intro: string,
  items: [string, string, string?][],
) {
  const p = page(id, title, intro);
  for (const [h, body, to] of items) {
    p.append(el("h3", h), el("p", body));
    if (to) p.append(link(to, pages.get(to)!.title + " →"));
  }
  return p;
}
function label(t: Element | null) {
  return (
    t?.getAttribute("aria-label") ||
    (t instanceof HTMLInputElement ? t.labels?.[0]?.innerText.trim() : "") ||
    (t instanceof HTMLButtonElement ? t.innerText.trim().slice(0, 48) : "")
  );
}
function observe(e: Event) {
  if (!(e.target instanceof Element)) return;
  const p = pages.get(location.hash.slice(1));
  if (!p?.status) return;
  const t = e.target.closest<HTMLElement>(
    "button,input,textarea,select,[role=treeitem],[role=separator]",
  );
  if (!t || !t.closest(".example,dialog,.live-head")) return;
  requestAnimationFrame(() => {
    const f = document.activeElement;
    let action = label(t);
    if (t instanceof HTMLInputElement && t.type === "radio")
      action += " selected";
    if (t instanceof HTMLInputElement && t.type === "checkbox")
      action += t.checked ? " on" : " off";
    if (t instanceof HTMLSelectElement) action = t.selectedOptions[0].text;
    if (t.role === "separator") action += " · " + t.ariaValueNow + " px";
    if (t instanceof HTMLInputElement && t.type === "range")
      action += " · " + t.value + " px";
    if (t.getAttribute("aria-activedescendant"))
      action +=
        " · " +
        label(
          document.getElementById(t.getAttribute("aria-activedescendant")!),
        );
    if (f !== t && f !== document.body && label(f))
      action = "Focus on " + label(f);
    if (action) {
      if (t === f && e.type === "focusin") action = "Focus on " + action;
      if (
        e instanceof KeyboardEvent &&
        e.type === "keyup" &&
        [
          "Escape",
          "Enter",
          "ArrowLeft",
          "ArrowRight",
          "ArrowDown",
          "ArrowUp",
          "Tab",
        ].includes(e.key)
      )
        action = e.key + " → " + action;
      if (
        e instanceof KeyboardEvent &&
        e.type === "keyup" &&
        e.key === "Escape" &&
        f !== document.body
      )
        action = "Escape → Focus on " + label(f);
      p.status!.textContent = action;
    }
  });
}
for (const ev of ["click", "focusin", "input", "change", "keyup", "pointerup"])
  document.addEventListener(ev, observe, true);
