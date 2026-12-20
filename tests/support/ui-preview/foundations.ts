import { iconNames } from "../../../src/ui-kit/icons";
import { uiButton, icon, notice, toolbar } from "../../../src/ui-kit";
import { el, box, page, link, implementation, pages, prose } from "./guide";
export function addFoundations() {
  const icons = iconNames();
  const iconsGrid = box("icons"),
    chosen = el("code", "Choose an icon to see its name.");
  for (const key of icons) {
    const b = uiButton(key, "quiet", icon(key));
    b.onclick = () => (chosen.textContent = 'icon("' + key + '")');
    iconsGrid.append(b);
  }
  const ip = page(
    "icons",
    "Icons",
    "Find an existing symbol and select it to get the exact call.",
    chosen,
    iconsGrid,
  );
  implementation(ip, "icons", 'iconButton("folder", "Show files", showFiles)');
  const palette = box("palette");
  for (const role of Array.from(getComputedStyle(document.documentElement))
    .filter((k) =>
      /^--(text-|surface-|element-|border-|focus$|control-accent|status-|editor-foreground|terminal-foreground)/.test(
        k,
      ),
    )
    .sort()) {
    const val = getComputedStyle(document.documentElement)
        .getPropertyValue(role)
        .trim(),
      sw = el("i");
    sw.style.background = val;
    palette.append(box("swatch", sw, el("code", role), el("span", val)));
  }
  page(
    "color-roles",
    "Color roles",
    "Choose by meaning. Pair status colors with a label or symbol. Values come from the current theme.",
    palette,
    el("code", "src/ui-kit/theme.css", "path"),
  );
  const scale = box("scale");
  for (const token of [
    "space-1",
    "space-2",
    "space-3",
    "space-4",
    "space-6",
    "control-height",
    "toolbar-height",
  ]) {
    const value = getComputedStyle(document.documentElement).getPropertyValue(
        "--" + token,
      ),
      bar = el("i");
    bar.style.width = value;
    scale.append(
      box("measure", el("code", "--" + token), bar, el("span", value)),
    );
  }
  page(
    "spacing",
    "Spacing and layout",
    "Use distance to show which actions belong together.",
    scale,
    el("h3", "In a toolbar"),
    toolbar(
      uiButton("Open", "default", icon("folder")),
      uiButton("Cancel"),
      uiButton("Save", "primary"),
    ),
    el(
      "p",
      "Keep 4 px between an icon and its label, 8 px between related actions, 12–16 px between groups and 24 px between sections. Let long content give up space first.",
    ),
    link("tools", "Try a toolbar with a long name →"),
  );
  const type = box("type");
  for (const [token, label, sampleText] of [
    ["ui-font-size", "Interface", "Open recent workspace"],
    ["font-small", "Secondary", "Updated just now"],
    ["chat-font-size", "Conversation", "I checked the retry limit."],
    ["editor-font-size", "Code", "const retries = 3"],
  ]) {
    const t = el(token === "editor-font-size" ? "code" : "span", sampleText);
    t.style.fontSize = "var(--" + token + ")";
    type.append(box("type-row", el("code", "--" + token), t));
  }
  page(
    "type",
    "Typography",
    "Change the interface size in the header. Chat and code keep their own scales.",
    type,
    el("h3", "Hierarchy"),
    el(
      "p",
      "Use the normal UI size for actions and labels. Keep secondary context quieter. Preserve readable file names when text grows.",
    ),
    link("tree", "Try large text in the file tree →"),
  );
  const principles = prose(
    "principles",
    "Do less",
    "Give people fewer things to learn and developers fewer things to maintain. Make the familiar way the easiest way.",
    [
      [
        "Remove work first",
        "Before adding a button, ask whether Cod can eliminate the step. If a draft fails to save, keep the text and caret. Let the user retry in place. Nobody should have to copy text somewhere safe, reopen a pane and paste it back.",
      ],
      [
        "Make one choice well",
        "Choose a sensible default. Add a setting only when two real needs conflict. A second way to open the same file needs a reason, such as keeping the keyboard path as direct as a click.",
      ],
      [
        "Reuse the behavior",
        "A familiar control should work the same way everywhere. Share its keyboard handling, focus, sizing and recovery along with its appearance. People should only have to learn it once.",
      ],
      [
        "Refactor until the old path can go",
        "When two features solve the same problem, improve the existing implementation so both can use it. Move both callers over. Delete the duplicate code, overrides and obsolete options. Check both tasks, including cancellation and failure.",
      ],
      [
        "Keep the shared part small",
        "If a component needs a flag for every screen, it knows too much. Keep the common rule in one place and let each feature own its data and decisions. A little repeated wiring can be simpler than a new framework.",
      ],
    ],
  );
  principles.append(
    el("h3", "One tree, two sources"),
    el(
      "p",
      "Editor reads live files. Review reads a snapshot. That difference belongs in how each gets its files. Why would it change the gap between a folder icon and its name?",
    ),
    box(
      "connections",
      link("tree", "Try resizing the tree →"),
      link("focus", "Test focus after Cancel →"),
    ),
    el("h3", "What got simpler?"),
    el(
      "p",
      "Name a step the user can skip, a rule they no longer have to remember or a code path we deleted. Hiding an action in a menu may save space while adding work. Count the whole task.",
    ),
  );
  prose(
    "words",
    "Writing for Cod",
    "Use the words people need to decide what to do next.",
    [
      [
        "Name the action",
        "Use “Save” and “Cancel” in a comment form. Keep “Open File” when it distinguishes the working file from the diff.",
        "buttons",
      ],
      [
        "Keep a setting stable",
        "“Wrap long lines” works in both states. The switch shows whether wrapping is enabled.",
        "switch",
      ],
      [
        "Say what survived",
        "“Couldn’t save draft. Your text is still here.” Put Retry beside the message. Only promise what the application can verify.",
        "warnings-and-errors",
      ],
    ],
  );
  const chooser = page(
    "choosing-a-control",
    "Choosing a component",
    "What should happen when someone acts?",
  );
  function row(id: string, label: string, symbol: string) {
    const a = link(id, "");
    a.className = "route";
    a.append(
      icon(symbol),
      el("span", label),
      el("small", pages.get(id)!.title),
      icon("chevron"),
    );
    return a;
  }
  for (const [id, label, symbol] of [
    ["buttons", "Run a command", "check"],
    ["switch", "Toggle one preference", "left"],
    ["segmented-control", "Compare a few views", "split"],
    ["select", "Pick from a longer list", "chevron"],
    ["choices", "Choose a model in limited space", "conversation"],
    ["picker", "Filter many results", "file"],
    ["fields", "Enter a name or message", "conversation"],
    ["stepper", "Adjust a number", "plus"],
    ["dialog", "Ask for a decision", "shield"],
    ["menus", "Offer occasional actions", "more"],
    ["warnings-and-errors", "Recover from a failure", "reload"],
  ])
    chooser.append(row(id, label, symbol));
  function related(id: string, title: string, text: string, targets: string[]) {
    const p = pages.get(id)!.section;
    const part = box(
      "lesson",
      el("h3", title),
      el("p", text),
      box(
        "connections",
        ...targets.map((t) => link(t, pages.get(t)!.title + " →")),
      ),
    );
    const dev = p.querySelector(".dev");
    if (dev) dev.before(part);
    else p.append(part);
  }
  related(
    "buttons",
    "Which button should stand out?",
    "Try giving both review actions the same emphasis. Notice how it changes the decision.",
    ["emphasis"],
  );
  related(
    "notices",
    "What happens after an error?",
    "The message describes the problem. The recovery action must keep the draft available.",
    ["warnings-and-errors", "pending"],
  );
  related(
    "warnings-and-errors",
    "Separate tone from behavior",
    "A warning can leave approval available. A failed save needs a retry. Each requires a different next step.",
    ["notices", "review"],
  );
  related(
    "dialog",
    "Where does the next key go?",
    "A dialog can close correctly and still lose the selection that the user was editing.",
    ["focus"],
  );
  related(
    "segmented-control",
    "When to use a switch",
    "Choose a segment to change views. Use a switch when a single preference can be on or off.",
    ["switch", "choosing-a-control"],
  );
  related(
    "emphasis",
    "Apply the rule",
    "Compare button styles, then try responding to a warning during approval.",
    ["buttons", "review"],
  );
  related(
    "review",
    "What should a warning interrupt?",
    "Approval still applies to the displayed revision. Explain that boundary before the user decides.",
    ["notices", "emphasis"],
  );
  const color = pages.get("color-roles")!.section;
  color
    .querySelector(".palette")!
    .before(
      el("h3", "Does the message survive without color?"),
      box(
        "notice-stack",
        notice(
          "The working file changed. Approval covers this revision.",
          "warning",
        ).element,
        notice("Save failed. Your draft is still here.", "error").element,
      ),
      el(
        "p",
        "Yellow draws attention to a risk. Red marks a failure. The words must still explain what happened if the colors look alike.",
      ),
      box(
        "connections",
        link("notices", "Compare notice states →"),
        link("warnings-and-errors", "Try recovery →"),
      ),
      el("h3", "Theme reference"),
    );
  return row;
}
