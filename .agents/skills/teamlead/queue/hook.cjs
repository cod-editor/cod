const { spawnSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const path = require("node:path");

const { pending, promptCue, recordPrompt, uuid } = require("./intake.cjs");

const repository = "cod-editor/cod";
const intakeCue = "Review ready local intake";
const active = /^In (progress|review)$/i;
const owners = /^agent: (Alex|Ada|Ilya|Iris|Leo|Mira|Nora)$/i;
const validId = (n) => Number.isSafeInteger(n) && n > 0;
const query = `query($endCursor: String) {
  organization(login:"cod-editor") { projectV2(number:1) { number } }
  repository(owner:"cod-editor", name:"cod") {
    issues(first:100, states:OPEN, after:$endCursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number updatedAt
        labels(first:100) { nodes { name } pageInfo { hasNextPage } }
        projectItems(first:100) {
          pageInfo { hasNextPage }
          nodes {
            project { number owner { ... on Organization { login } } }
            fieldValueByName(name:"Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
          }
        }
      }
    }
  }
}`;

function gh(args) {
  const result = spawnSync("gh", args, {
    encoding: "utf8",
    timeout: 8000,
    killSignal: "SIGKILL",
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GH_PROMPT_DISABLED: "1" },
  });
  if (result.status !== 0 || result.error) throw new Error("unavailable");
  return JSON.parse(result.stdout);
}

function readIssues(run) {
  const pages = run([
    "api",
    "graphql",
    "--paginate",
    "--slurp",
    "-f",
    "query=" + query,
  ]);
  if (!Array.isArray(pages) || !pages.length) throw new Error("missing pages");
  return pages.flatMap(({ data, errors }, i) => {
    const issues = data?.repository?.issues;
    const more = i + 1 < pages.length;
    if (
      errors?.length ||
      data?.organization?.projectV2?.number !== 1 ||
      issues?.pageInfo?.hasNextPage !== more
    )
      throw new Error("incomplete board");
    return issues.nodes.map(({ number, updatedAt, labels, projectItems }) => {
      if (
        !validId(number) ||
        labels.pageInfo.hasNextPage !== false ||
        projectItems.pageInfo.hasNextPage !== false
      )
        throw new Error("incomplete issue");
      const item = projectItems.nodes.find(
        ({ project }) =>
          project.number === 1 && project.owner.login === "cod-editor",
      );
      return {
        number,
        status: item?.fieldValueByName?.name,
        updatedAt,
        names: labels.nodes.map(({ name }) => name),
      };
    });
  });
}

function readPulls(run) {
  // gh pr list paginates automatically up to the requested limit.
  const pulls = run([
    "pr",
    "list",
    "--repo",
    repository,
    "--state",
    "open",
    "--limit",
    "1000",
    "--json",
    "number,isDraft,headRefOid,statusCheckRollup,closingIssuesReferences",
  ]);
  if (!Array.isArray(pulls) || pulls.length >= 1000)
    throw new Error("incomplete pulls");
  const linked = new Map();
  for (const pull of pulls) {
    if (!validId(pull.number) || pull.isDraft) continue;
    const gate = pull.statusCheckRollup?.find(
      (check) => check.workflowName === "Check" && check.name === "e2e",
    );
    const running = pull.statusCheckRollup?.some(
      (check) =>
        check.workflowName === "Check" && check.status === "IN_PROGRESS",
    );
    for (const ref of pull.closingIssuesReferences) {
      if (
        ref.repository?.name !== "cod" ||
        ref.repository.owner?.login !== "cod-editor"
      )
        continue;
      linked.set(ref.number, {
        number: pull.number,
        head: pull.headRefOid,
        gate,
        running,
      });
    }
  }
  return linked;
}

function timestamp(value) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(
      value,
    )
  )
    return NaN;
  // Date.parse rolls some nonexistent calendar days into the following month.
  const day = value.slice(0, 10);
  const stamp = Date.parse(value);
  return Number.isFinite(stamp) && new Date(day).toISOString().startsWith(day)
    ? stamp
    : NaN;
}

function cues(issues, pulls, local, now) {
  const lines = new Set();
  for (const { number, status, names, updatedAt } of issues) {
    const records = local.checkpoints.filter((entry) => entry.issue === number);
    if (records.some((entry) => entry.paused === true)) continue;
    if (!status) lines.add("Verify board status #" + number);
    const record = records.length === 1 ? records[0] : undefined;
    const resume = record?.resume;
    if (status === "Todo") {
      lines.add("Todo #" + number);
      continue;
    }
    if (status !== "Blocked" && !active.test(status)) continue;
    const agents = names.map((name) => owners.exec(name)?.[1]).filter(Boolean);
    const owned = agents.length === 1;
    const matches =
      owned &&
      typeof record?.owner === "string" &&
      record.owner.toLowerCase() === agents[0].toLowerCase();
    const checked = timestamp(resume?.checkedAt);
    const later =
      matches &&
      ["waiting", "working"].includes(resume?.state) &&
      timestamp(resume.checkAt) > now &&
      checked <= now &&
      checked >= timestamp(updatedAt);
    if (status === "Blocked") {
      if (!later) lines.add("Recheck blocker #" + number);
      continue;
    }
    if (!owned || (record && !matches)) lines.add("Verify owner #" + number);
    const pull = pulls?.get(number);
    if (pull?.gate?.status === "COMPLETED")
      lines.add(
        (pull.gate.conclusion === "SUCCESS"
          ? "Check passed on PR #"
          : "Check needs attention on PR #") + pull.number,
      );
    if (!later) lines.add("Reconcile active #" + number);
    else if (
      resume.state === "waiting" &&
      !pull?.running &&
      pull?.gate?.status !== "COMPLETED"
    )
      lines.add("Verify active wait #" + number);
  }
  return [...lines];
}

function readyIntake(dir) {
  try {
    return /^- \[ready\] \S/m.test(
      readFileSync(path.join(dir, "intake.md"), "utf8"),
    );
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return false;
  }
}

function localState(dir, thread) {
  if (readFileSync(path.join(dir, "target-thread"), "utf8").trim() !== thread)
    return;
  try {
    const state = JSON.parse(
      readFileSync(path.join(dir, "continuation.json"), "utf8"),
    );
    if (state.paused === true) return;
    if (
      state.paused === false &&
      Array.isArray(state.checkpoints) &&
      state.checkpoints.every((item) => validId(item?.issue))
    )
      return {
        ...state,
        readyIntake: readyIntake(dir),
        prompts: pending(dir, thread),
      };
  } catch {}
  return { invalid: true, checkpoints: [], prompts: pending(dir, thread) };
}

function hook(input, dir, run = gh) {
  const event = input?.hook_event_name;
  if (
    !uuid.test(input?.session_id) ||
    input.agent_id ||
    (event !== "UserPromptSubmit" &&
      !(event === "Stop" && input.stop_hook_active === false))
  )
    return {};
  let local;
  try {
    local = localState(dir, input.session_id);
  } catch {
    return {};
  }
  if (!local) return {};
  let issues, pulls;
  const notes = [];
  if (
    event === "UserPromptSubmit" &&
    uuid.test(input.turn_id) &&
    typeof input.prompt === "string"
  ) {
    try {
      recordPrompt(dir, input.session_id, input.prompt);
    } catch {
      notes.push("Prompt receipt unavailable. Check recent requests manually");
    }
  }
  try {
    issues = readIssues(run);
    if (issues.some((issue) => active.test(issue.status)))
      pulls = readPulls(run);
  } catch {
    notes.push(issues ? "PR check unavailable" : "Board check unavailable");
  }
  // An explicit pause or rebind during a network call wins.
  try {
    local = localState(dir, input.session_id);
  } catch {
    return {};
  }
  if (!local) return {};
  if (local.prompts.length) notes.unshift(promptCue);
  if (local.readyIntake) notes.push(intakeCue);
  if (local.invalid)
    notes.push(
      "Missing or invalid local checkpoints. Restore them and verify pauses before assigning work",
    );
  if (issues) notes.push(...cues(issues, pulls, local, Date.now()));
  if (!notes.length) return {};
  const reason = context(notes);
  return event === "Stop"
    ? { decision: "block", reason }
    : {
        hookSpecificOutput: { hookEventName: event, additionalContext: reason },
      };
}

function context(notes) {
  return (
    "Internal Cod Teamlead queue context. " +
    notes.slice(0, 100).join(". ") +
    (notes.length > 100 ? ". Check remaining board items." : ".") +
    " Recheck live work, checkpoints and CI. Respect user pauses and existing assignments. Follow the Teamlead skill."
  );
}

if (require.main === module) {
  const dir =
    process.argv[2] ??
    path.resolve(__dirname, "../../../../artifacts/teamlead-queue");
  let reply = {};
  try {
    reply = hook(JSON.parse(readFileSync(0, "utf8")), dir);
  } catch {}
  process.stdout.write(JSON.stringify(reply));
}
module.exports = {
  intakeCue,
  hook,
  cues,
  readIssues,
  readPulls,
  gh,
  active,
  uuid,
  localState,
  context,
  timestamp,
};
