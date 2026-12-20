import { el, box, details, pages, prose, rev, docs } from "./guide";
const workflows = {
  files: "Files and Review",
  chat: "Chat and agents",
  workspaces: "Workspaces and tabs",
  interactions: "Search and settings",
};
const taskPage: Record<string, string> = {
  "Browse a project or a Review snapshot": "tree",
  "Find and open a file": "picker",
  "Choose a folder or Save As": "dialog",
  "Edit and save": "editor",
  "Read a preview": "tabs",
  "Inspect Git changes": "tools",
  "Review and comment": "fields",
  "Approve or recover delivery": "review",
  "Connect an agent": "dialog",
  "Trust a hook or approve a tool": "focus",
  "Choose a provider and model": "choices",
  "Save and send": "warnings-and-errors",
  "Follow up or stop": "pending",
  "Answer a question": "fields",
  "Read replies and history": "warnings-and-errors",
  "Inspect work": "menus",
  "Return to a session": "focus",
  "Find and open a workspace or tab": "picker",
  "Close or reopen a workspace": "dialog",
  "Recover when saved state cannot open": "warnings-and-errors",
  "Rename a chat in Overview or on its tab": "tabs",
  "Open a tab, pin it, move it across panes or undo a close": "tabs",
  "Navigate, reload or recover a failed page": "pending",
  "Find a saved page, edit it or recover from failed removal": "picker",
  "Manage site access, protection, downloads and browser-owned content":
    "dialog",
  "Run a shell, interrupt it or recover missing output": "focus",
  "Connect by SSH alias, cancel a slow connection or resume a disconnected workspace":
    "pending",
  "Update the desktop or Linux host and retry safely": "warnings-and-errors",
  "Filter Commands, move with arrows and press Enter": "picker",
  "Look up a shortcut": "focus",
  "Open a file by name or search its contents and choose a matching line":
    "picker",
  "Find in the current pane, move forward or backward and close": "fields",
  "Filter Settings, change or reset a value and recover from an invalid file or partial reset":
    "switch",
  "Answer a prompt": "focus",
  "Defer integration, reopen it from Commands, preview the destination and cancel or install":
    "dialog",
};
function rich(s: string) {
  const p = el("p");
  for (const v of s.split(/(\[[^\]]+\]\([^)]+\)|`[^`]+`|\*\*[^*]+\*\*)/g)) {
    const m = v.match(/^\[(.+)\]\((.+)\)$/);
    if (m) {
      const a = el("a", m[1]);
      a.href = new URL(
        m[2],
        "https://github.com/cod-editor/cod/blob/" +
          rev +
          "/docs/design/guide.md",
      ).href;
      a.target = "_blank";
      a.rel = "noopener";
      p.append(a);
    } else if (v.startsWith("`")) p.append(el("code", v.slice(1, -1)));
    else if (v.startsWith("**")) p.append(el("strong", v.slice(2, -2)));
    else p.append(v);
  }
  return p;
}
export function addWorkflows() {
  const tasks: {
    task: string;
    d: HTMLDetailsElement;
    id: string;
    area: string;
  }[] = [];
  for (const [id, title] of Object.entries(workflows)) {
    for (const row of docs[id]) {
      let [task, goal, impl, tests] = row;
      if (row.length === 3) {
        tests = impl;
        impl = goal;
        goal = task;
        task = task.split(".")[0];
      }
      if (id === "workspaces") {
        const files = goal;
        goal = task;
        task = task.split(".")[0];
        impl = impl + " " + files;
      }
      const target = taskPage[task],
        d = details(task, rich(goal));
      const p = pages.get(target)?.section;
      if (!p) throw Error("Assign a guide page for task " + task);
      let examples = p.querySelector(".workflows");
      if (!examples) {
        examples = box("workflows", el("h3", "In Cod"));
        const dev = p.querySelector(".dev");
        if (dev) dev.before(examples);
        else p.append(examples);
      }
      d.className = "workflow";
      d.append(
        el("small", title),
        details("Source and verification", rich(impl), rich(tests)),
      );
      examples.append(d);
      tasks.push({ task, d, id: target, area: title });
    }
  }
  const contributing = prose(
    "contribute",
    "Change a pattern",
    "Trace one real task through success, cancellation and recovery.",
    [
      [
        "1. Find the existing behavior",
        "Search for the task. Try the linked example and read the source under Implementation. Check the caller and one neighbor before adding another variant.",
        "tree",
      ],
      [
        "2. Make the smallest shared change",
        "Keep data and actions with the feature. Put shared hit targets, navigation, focus and visual states in the control. Remove obsolete overrides. Update the example and the guide together.",
      ],
      [
        "3. Exercise the result",
        "Try keyboard and pointer, larger text, a narrow pane and a second failure. Verify where the next key goes. Compare the real workflow locally and on the paired host.",
      ],
      [
        "4. Verify in isolation",
        "The gallery uses sample data. Run the relevant Electron suite for persistence, native views and host behavior. Example for segmented controls",
      ],
    ],
  );
  contributing.append(
    el("pre", "scripts/verify-electron-linux.sh tests/e2e/ui-segments.spec.ts"),
    el("h3", "Rebuild the guide"),
    el("pre", "node scripts/build-ui-preview.mjs gallery"),
    el(
      "p",
      "Source snapshot " +
        rev.slice(0, 10) +
        " · docs/design/README.md · tests/support/ui-preview",
    ),
  );
  return { tasks, contributing };
}
