import { previewFrame } from "./frame";
import { iconNames } from "../../../src/ui-kit/icons";
import { textField, uiButton, notice, icon } from "../../../src/ui-kit";
import { addStories } from "./stories";
import { addWorkflows } from "./workflows";
import { el, box, page, link, pages, api, home, inputFor } from "./guide";
import { addFoundations } from "./foundations";
const icons = iconNames();
const stage = previewFrame("Cod design system");
stage.classList.add("gallery");
const nav = el("nav"),
  index = box("index"),
  filter = textField("search"),
  shell = box("catalog");
filter.placeholder = "Search the guide";
filter.ariaLabel = "Search the guide";
nav.ariaLabel = "Design system";
nav.append(filter, index);
stage.before(shell);
shell.append(nav, stage);
addStories();
const row = addFoundations();
const { tasks, contributing } = addWorkflows();
const landing = page(
  home,
  "How Cod works",
  "Try one decision from three angles. What should the user notice, which part can we reuse, and how should it behave?",
);
const exampleDraft = inputFor(
  "textarea",
  "Sample draft",
  "Please check the retry limit.",
);
exampleDraft.rows = 2;
const retryDemo = uiButton("Retry"),
  restart = uiButton("Reset", "quiet");
const failedDemo = notice(
  "Couldn’t save. Your draft is still here.",
  "error",
  retryDemo,
);
const resetDemo = () => {
  failedDemo.element.dataset.tone = "error";
  failedDemo.message.textContent = "Couldn’t save. Your draft is still here.";
  retryDemo.hidden = false;
};
restart.onclick = () => {
  resetDemo();
  exampleDraft.focus();
};
retryDemo.onclick = () => {
  failedDemo.element.dataset.tone = "info";
  failedDemo.message.textContent = "Draft saved in this example.";
  retryDemo.hidden = true;
  exampleDraft.focus();
};
exampleDraft.oninput = () => {
  if (retryDemo.hidden) failedDemo.message.textContent = "Draft edited.";
};
landing.append(
  box(
    "live",
    box("live-head", el("span", "A draft fails to save"), restart),
    box("draft-demo", exampleDraft, failedDemo.element),
    box(
      "trail",
      el(
        "span",
        "Edit the draft, choose Retry, then keep typing. Where did the next character go?",
      ),
    ),
  ),
);
for (const [group, id, question, desc] of [
  [
    "Foundations",
    "color-roles",
    "How do we communicate failure?",
    "Color draws attention. Words explain what happened.",
  ],
  [
    "Components",
    "notices",
    "What can we reuse?",
    "A notice holds a message and an optional action.",
  ],
  [
    "Patterns",
    "warnings-and-errors",
    "How does the user recover?",
    "Keep the text, retry the save and return focus to the draft.",
  ],
]) {
  const a = link(id, "");
  a.className = "guide-row";
  a.append(
    el("strong", group),
    box("explanation", el("b", question), el("p", desc)),
    icon("chevron"),
  );
  landing.append(a);
}
landing.append(
  el("h3", "Try another decision"),
  row("emphasis", "Should Open File stand out?", "review"),
  row("choosing-a-control", "Switch, menu or segmented control?", "split"),
  box(
    "connections",
    link("principles", "Why Cod does less →"),
    link("contribute", "Developer guide →"),
  ),
);
const groups: Record<string, string[]> = {
  Foundations: [
    "start",
    "principles",
    "color-roles",
    "type",
    "spacing",
    "icons",
    "words",
  ],
  Components: [
    "buttons",
    "fields",
    "stepper",
    "switch",
    "segmented-control",
    "select",
    "choices",
    "menus",
    "notices",
    "dialog",
    "tools",
    "picker",
    "tree",
    "tabs",
    "editor",
  ],
  Patterns: [
    "choosing-a-control",
    "emphasis",
    "focus",
    "pending",
    "warnings-and-errors",
    "review",
  ],
};
contributing.firstChild!.textContent = "Development";
contributing.append(link(home, "Back to overview →"));
for (const { section } of pages.values()) stage.append(section);
const sectionLinks = box("sections");
for (const [heading, ids] of Object.entries(groups)) {
  const a = link(ids[0], heading);
  sectionLinks.append(a);
}
index.before(sectionLinks);
const links: {
  a: HTMLAnchorElement;
  head: HTMLElement;
  id: string;
  text: string;
}[] = [];
for (const [group, ids] of Object.entries(groups)) {
  const head = el("div", group, "group");
  index.append(head);
  for (const id of ids) {
    const { section, title } = pages.get(id)!;
    section.firstChild!.textContent = group;
    const a = link(id, id === home ? "Overview" : title);
    a.dataset.section = group;
    index.append(a);
    links.push({
      a,
      head,
      id,
      text: [
        title,
        a.textContent,
        group,
        section.querySelector("p")?.textContent,
        api[id],
        id === "icons" ? icons.join(" ") : "",
        id === "warnings-and-errors"
          ? "save draft retry reconnect feedback"
          : id === "tree"
            ? "folder directory resize"
            : id === "editor"
              ? "syntax highlighting"
              : "",
      ]
        .join(" ")
        .toLowerCase(),
    });
  }
}
let requestedTask: HTMLDetailsElement | undefined;
const hits = box("hits");
index.append(hits);
function searchGuide() {
  const q = filter.value.trim().toLowerCase(),
    matches = (t: string) =>
      q.split(/\s+/).every((w) => t.toLowerCase().includes(w));
  index.classList.toggle("searching", !!q);
  hits.replaceChildren();
  for (const { a, head, text } of links) {
    head.hidden = !!q;
    a.hidden = !matches(text);
  }
  if (q && matches("development developer guide change a pattern"))
    hits.append(link("contribute", "Developer guide"));
  if (q)
    for (const { task, d, id, area } of tasks)
      if (
        matches(task + " " + area + " " + d.querySelector("p")!.textContent)
      ) {
        const a = link(id, task);
        a.onclick = () => {
          requestedTask = d;
        };
        if (task.toLowerCase() === q) hits.prepend(a);
        else hits.append(a);
      }
  if (!index.querySelector("a:not([hidden])"))
    hits.append(el("p", "No matches. Try “files” or “save”."));
}
index.onclick = (event) => {
  const a = event.target instanceof Element && event.target.closest("a");
  if (a && location.hash === a.hash) {
    event.preventDefault();
    show();
  }
};
filter.oninput = searchGuide;
filter.onkeydown = (e) => {
  if (e.key === "Escape") {
    filter.value = "";
    searchGuide();
  }
  if (e.key === "Enter") {
    const items = [
      ...index.querySelectorAll<HTMLAnchorElement>("a:not([hidden])"),
    ];
    (
      items.find(
        (a) =>
          a.textContent.toLowerCase() === filter.value.trim().toLowerCase(),
      ) || items[0]
    )?.click();
  }
};
function show() {
  const id = pages.has(location.hash.slice(1)) ? location.hash.slice(1) : home;
  if (filter.value) {
    filter.value = "";
    searchGuide();
  }
  for (const [k, { section }] of pages) section.hidden = k !== id;
  for (const { a, id: k } of links)
    if (id === k) a.ariaCurrent = "page";
    else a.removeAttribute("aria-current");
  for (const a of sectionLinks.children) {
    const current = groups[a.textContent!].includes(id);
    if (current) a.ariaCurrent = "location";
    else a.removeAttribute("aria-current");
  }
  for (const { a } of links)
    a.classList.toggle(
      "other-section",
      id !== "contribute" && !groups[a.dataset.section!].includes(id),
    );
  const active = index.querySelector("[aria-current]");
  if (active && !filter.value)
    active.scrollIntoView({ block: "nearest", inline: "nearest" });
  const p = pages.get(id)!;
  p.section.querySelector("h2")!.focus({ preventScroll: true });
  stage.scrollTop = 0;
  if (requestedTask) {
    requestedTask.open = true;
    requestedTask.querySelector("summary")!.focus();
    requestedTask.scrollIntoView({ block: "nearest" });
    requestedTask = undefined;
  }
  window.scrollTo(0, 0);
  document.title = (id === home ? "Cod" : p.title) + " · Design system";
}
window.onhashchange = show;
show();
