import { languageFor } from "../editor-highlight";
import type { ReviewedGitFile } from "../reviews/git-source";
import type { Range as CommentRange } from "../reviews/snapshots";
import { iconButton } from "../ui-kit";
import { paintLines, reviewTextColumn } from "./review-source";

export function prepareGitSource(
  source: HTMLElement,
  file: ReviewedGitFile,
  lines: HTMLButtonElement[],
  ranges: CommentRange[],
  comment?: (index: number) => void,
) {
  const texts = lines.map((line) =>
    line.querySelector<HTMLElement>(".review-git-text")!,
  );
  // Context in Inline is displayed once, using the new revision. Both
  // highlighters still need that context to track multiline token boundaries.
  for (const side of ["old", "new"] as const) {
    const path = side === "old" ? file.oldPath : file.newPath;
    if (!path || languageFor(path) === "plaintext") continue;
    const rows = file.rows.filter(
      (row) => row[side === "old" ? "oldLine" : "newLine"] !== undefined,
    );
    const code = rows.map((row) => row.text).join("\n");
    if (code.length > 200_000) continue;
    const painted = rows.map(() => document.createElement("span"));
    paintLines(code, path, painted);
    const byLine = new Map(
      rows.map((row, index) => [
        side === "old" ? row.oldLine : row.newLine,
        painted[index],
      ]),
    );
    for (const [index, anchor] of ranges.entries()) {
      if (anchor.side !== side) continue;
      const token = byLine.get(anchor.startLine);
      if (token?.textContent && token.textContent === texts[index].textContent)
        texts[index].replaceChildren(...token.childNodes);
    }
  }

  source.onpointerdown = (event) => {
    if (event.button !== 0 || !(event.target instanceof Element)) return;
    source.toggleAttribute(
      "data-code-selection",
      !!event.target.closest(".review-line"),
    );
    const side =
      event.target.closest<HTMLElement>("[data-review-side]")?.dataset
        .reviewSide;
    if (side) source.dataset.selectSide = side;
  };
  source.oncopy = (event) => {
    const selection = window.getSelection();
    if (
      !selection?.rangeCount ||
      !event.clipboardData ||
      (event.target instanceof Element &&
        event.target.closest(".review-annotation"))
    )
      return;
    const selected = selection.getRangeAt(0);
    const side = source.dataset.selectSide;
    const parts: string[] = [];
    for (const [index, text] of texts.entries()) {
      if (side && side !== ranges[index].side) continue;
      if (selected.collapsed) {
        if (
          source.hasAttribute("data-line-range") &&
          lines[index].ariaPressed === "true"
        )
          parts.push(text.textContent);
      } else if (selected.intersectsNode(text)) {
        const start = text.contains(selected.startContainer)
          ? reviewTextColumn(
              text,
              selected.startContainer,
              selected.startOffset,
            )
          : 0;
        const end = text.contains(selected.endContainer)
          ? reviewTextColumn(text, selected.endContainer, selected.endOffset)
          : text.textContent.length;
        parts.push(text.textContent.slice(start, end));
      }
    }
    if (!parts.length) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", parts.join("\n"));
  };
  if (!comment) return;
  let index = 0;
  const action = iconButton("review", "Add comment", () => comment(index));
  action.classList.add("compact", "review-line-action");
  action.hidden = true;
  action.onpointerdown = (e) => e.preventDefault();
  source.append(action);
  source.onpointerover = (event) => {
    if (!(event.target instanceof Element) || action.contains(event.target))
      return;
    const line = event.target.closest<HTMLButtonElement>(".review-line");
    action.hidden = true;
    if (!line || event.buttons) return;
    index = lines.indexOf(line);
    const anchor = ranges[index];
    action.ariaLabel =
      action.title = `Add comment to ${anchor.side} line ${anchor.startLine}`;
    const rect = line.getBoundingClientRect();
    const origin = source.getBoundingClientRect();
    action.style.left = `${rect.left - origin.left + 4}px`;
    action.style.top = `${rect.top - origin.top}px`;
    action.hidden = false;
  };
  source.onpointerleave = () => {
    action.hidden = true;
  };
}
