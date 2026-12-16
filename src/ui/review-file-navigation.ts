import { actionTooltip, iconButton, toolbar, uiButton } from "../ui-kit";
import { formatShortcut } from "../keyboard";
import { keyboardPlatform } from "./keyboard-ui";
import type { ReviewedGitFile } from "../reviews/git-source";

interface Region {
  line: HTMLButtonElement;
  kind: string;
}

export function reviewFileNavigation(
  source: HTMLElement,
  content: HTMLElement,
  open: () => void,
  step: (direction: 1 | -1) => void,
) {
  const panel = document.createElement("div");
  panel.className = "review-file-panel";
  const viewport = document.createElement("div");
  viewport.className = "review-file-viewport";
  const marks = document.createElement("div");
  marks.className = "review-file-marks";
  const current = document.createElement("span");
  current.setAttribute("role", "status");
  const previous = iconButton("chevron", "Previous changed file", () =>
    step(-1),
  );
  const next = iconButton("chevron", "Next changed file", () => step(1));
  actionTooltip(previous, "Previous changed file");
  actionTooltip(next, "Next changed file");
  const filename = document.createElement("h3");
  const openButton = uiButton("Open File", "quiet");
  openButton.onclick = open;

  actionTooltip(openButton, "Open File", () =>
    formatShortcut("review.openFile", keyboardPlatform),
  );
  const added = document.createElement("span");
  const removed = document.createElement("span");
  const totals = toolbar(added, removed);
  totals.classList.add("review-file-totals");
  const up = iconButton("chevron", "Previous change in file", () =>
    jump(index - 1),
  );
  const down = iconButton("chevron", "Next change in file", () =>
    jump(index + 1),
  );
  const counter = uiButton("", "quiet");
  counter.onclick = () => jump(0);
  counter.title = "Go to first change";
  const changes = toolbar(up, counter, down);
  changes.classList.add("review-in-file");
  const files = toolbar(previous, current, next);
  files.classList.add("review-file-position");
  const header = toolbar(files, filename, openButton, totals, changes);
  header.classList.add("review-file-header");
  panel.append(header, viewport);
  viewport.append(source, marks);

  let regions: Region[] = [];
  let index = 0;
  function select(line?: HTMLElement) {
    index = 0;
    while (line && index + 1 < regions.length) {
      const next = regions[index + 1].line;
      if (
        next !== line &&
        !(next.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING)
      )
        break;
      index++;
    }
    counter.textContent = `${index + 1}/${regions.length}`;
    counter.ariaLabel = `Change ${index + 1} of ${regions.length}. Go to first change`;
    up.disabled = index === 0;
    down.disabled = index >= regions.length - 1;
    changes.style.visibility = regions.length ? "" : "hidden";
  }
  function jump(at: number) {
    const region = regions[at];
    if (!region) return;
    region.line.scrollIntoView({ block: "center" });
    region.line.focus({ preventScroll: true });
  }
  source.addEventListener("focusin", (event) => {
    const row = (event.target as Element).closest<HTMLElement>(".review-line");
    if (row) select(row);
  });
  function placeMarks() {
    if (!regions.length || !source.clientHeight) return;
    const origin = source.getBoundingClientRect().top - source.scrollTop;
    const scale = Math.max(0, source.clientHeight - 13) / source.scrollHeight;
    const positions = regions.map(
      ({ line }) => (line.getBoundingClientRect().top - origin) * scale,
    );
    marks.style.right = `${source.offsetWidth - source.clientWidth}px`;
    positions.forEach((top, i) => {
      (marks.children[i] as HTMLElement).style.top = `${top}px`;
    });
  }
  const resize = new ResizeObserver(placeMarks);
  resize.observe(content);
  resize.observe(source);
  marks.onwheel = (event) => {
    source.scrollBy(event.deltaX, event.deltaY);
    event.preventDefault();
  };
  function update(
    file: ReviewedGitFile | undefined,
    path: string | undefined,
    paths: string[],
    lines: HTMLButtonElement[],
    active: number,
    before: boolean,
    after: boolean,
  ) {
    const position = path ? paths.indexOf(path) : -1;
    current.textContent = `${position >= 0 ? position + 1 : "—"}/${paths.length}`;
    current.ariaLabel =
      position < 0
        ? `${paths.length} changed files`
        : `Changed file ${position + 1} of ${paths.length}`;
    previous.disabled = !before;
    next.disabled = !after;
    filename.textContent = path?.split("/").at(-1) ?? "";
    filename.title =
      file?.oldPath && file.newPath && file.oldPath !== file.newPath
        ? `${file.oldPath} → ${file.newPath}`
        : (path ?? "");
    filename.setAttribute("aria-description", filename.title);
    openButton.disabled = !file?.newPath;
    regions = [];
    let plus = 0,
      minus = 0;
    let group: Region | undefined;
    for (const line of lines) {
      const kind = line.dataset.diffKind;
      if (kind !== "added" && kind !== "removed") {
        group = undefined;
        continue;
      }
      if (kind === "added") plus++;
      else minus++;
      if (!group) {
        group = { line, kind };
        regions.push(group);
      } else if (group.kind !== kind) group.kind = "modified";
    }
    added.textContent = "+" + plus;
    removed.textContent = "−" + minus;
    totals.title = `${plus} added, ${minus} removed`;
    select(lines[active]);
    marks.replaceChildren(
      ...regions.map(({ kind }, i) => {
        const label =
          kind === "added"
            ? "Added"
            : kind === "removed"
              ? "Deleted"
              : "Modified";
        const mark = uiButton("", "quiet");
        mark.title = `${label} · Change ${i + 1} of ${regions.length}`;
        mark.ariaLabel = mark.title;
        mark.tabIndex = -1;
        mark.dataset.kind = kind;
        mark.onclick = () => jump(i);
        return mark;
      }),
    );
    placeMarks();
  }
  return { panel, update, openButton, dispose: () => resize.disconnect() };
}
