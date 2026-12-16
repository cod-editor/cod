const assert = require("node:assert/strict");
const { test } = require("node:test");
const { execFileSync } = require("node:child_process");
const {
  mkdtempSync,
  writeFileSync,
  rmSync,
  readFileSync,
  readdirSync,
} = require("node:fs");
const path = require("node:path");
const { tmpdir } = require("node:os");
const { hook, cues } = require("./hook.cjs");
const thread = "11111111-2222-3333-4444-555555555555";
const submit = {
  session_id: thread,
  hook_event_name: "UserPromptSubmit",
  prompt: "private prompt",
};
const stop = {
  session_id: thread,
  hook_event_name: "Stop",
  stop_hook_active: false,
};
const now = Date.parse("2026-03-01T14:00:00Z");
const before = "2026-03-01T13:00:00Z",
  after = "2026-03-01T15:00:00Z";
const active = {
  number: 1,
  names: ["agent: Mira"],
  status: "In progress",
  updatedAt: before,
};
const waiting = {
  issue: 1,
  owner: "Mira",
  resume: { state: "waiting", checkedAt: before, checkAt: after },
};
const local = { paused: false, checkpoints: [] };
function fixture(t, state = local) {
  const dir = mkdtempSync(path.join(tmpdir(), "cod-queue-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "target-thread"), thread + "\n");
  writeFileSync(path.join(dir, "continuation.json"), JSON.stringify(state));
  return dir;
}
const pageInfo = { hasNextPage: false };
function item(number, status = "Todo", names = []) {
  return {
    number,
    updatedAt: before,
    labels: { nodes: names.map((name) => ({ name })), pageInfo },
    projectItems: {
      pageInfo,
      nodes: [
        {
          project: { owner: { login: "other" }, number: 1 },
          fieldValueByName: { name: "Todo" },
        },
        {
          project: { owner: { login: "cod-editor" }, number: 1 },
          fieldValueByName: { name: status },
        },
      ],
    },
  };
}
function page(nodes, more = false) {
  return {
    data: {
      organization: { projectV2: { number: 1 } },
      repository: { issues: { nodes, pageInfo: { hasNextPage: more } } },
    },
  };
}
test("a trusted checkout without the binding, unrelated threads, agents and repeated stops never scan or speak", (t) => {
  const dir = fixture(t);
  let calls = 0;
  const run = () => {
    calls++;
    return [page([item(1)])];
  };
  for (const event of [
    { ...submit, session_id: "21111111-2222-3333-4444-555555555555" },
    { ...submit, agent_id: "child" },
    { ...stop, stop_hook_active: true },
    { ...stop, stop_hook_active: undefined },
    { ...submit, hook_event_name: "Interrupt" },
    null,
  ])
    assert.deepEqual(hook(event, dir, run), {});
  writeFileSync(
    path.join(dir, "continuation.json"),
    JSON.stringify({ ...local, paused: true }),
  );
  assert.deepEqual(hook(stop, dir, run), {});
  assert.deepEqual(hook(submit, path.join(dir, "unbound"), run), {});
  assert.equal(calls, 0);
});
test("paginated Todo and missing execution surface even while other work is active, with no free-form input", (t) => {
  const dir = fixture(t, {
    paused: false,
    checkpoints: [
      { issue: 8, paused: true },
      {
        ...waiting,
        resume: {
          state: "working",
          checkedAt: before,
          checkAt: "2099-01-01T00:00:00Z",
        },
      },
    ],
  });
  const run = (args) => {
    if (args[0] === "pr") return [];
    assert.ok(args.includes("--paginate"));
    assert.ok(args.includes("--slurp"));
    return [
      page(
        [item(1, "In Progress", active.names), item(8), item(9, "Deferred")],
        true,
      ),
      page([
        item(23),
        item(24, "In progress", ["agent: evil"]),
        item(25, "Blocked"),
        item(26, "private prompt"),
      ]),
    ];
  };
  const result = hook(submit, dir, run);
  assert.equal(result.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  const text = result.hookSpecificOutput.additionalContext;
  assert.match(text, /Todo #23/);
  assert.match(text, /Verify owner #24/);
  assert.match(text, /Recheck blocker #25/);
  assert.doesNotMatch(text, /#1\b|#8|#9|#26|evil|private prompt/);
  assert.deepEqual(hook(stop, dir, run), { decision: "block", reason: text });
  assert.deepEqual(
    hook(stop, dir, () => [page([])]),
    {},
  );
});
test("active owner conflicts, missing work, ready steps, invalid and due dates are actionable", () => {
  const check = (issue, record) =>
    cues([issue], new Map(), { checkpoints: record ? [record] : [] }, now);
  assert.deepEqual(check(active, waiting), ["Verify active wait #1"]);
  assert.deepEqual(check({ ...active, status: "Blocked" }, waiting), []);
  assert.deepEqual(check(active), ["Reconcile active #1"]);
  assert.deepEqual(check(active, { ...waiting, owner: "Leo" }), [
    "Verify owner #1",
    "Reconcile active #1",
  ]);
  assert.ok(
    check(
      { ...active, names: ["agent: Mira", "agent: Nora"] },
      waiting,
    ).includes("Verify owner #1"),
  );
  for (const issue of [active, { ...active, status: "Blocked" }]) {
    assert.deepEqual(
      check(issue, {
        ...waiting,
        resume: { ...waiting.resume, state: "working" },
      }),
      [],
    );
    assert.deepEqual(check(issue, { ...waiting, paused: true }), []);
    assert.ok(
      check({ ...issue, updatedAt: "2026-03-01T13:01:00Z" }, waiting).length,
    );
    for (const checkedAt of [undefined, "invalid", after])
      assert.ok(
        check(issue, { ...waiting, resume: { ...waiting.resume, checkedAt } })
          .length,
      );
    for (const resume of [
      undefined,
      {},
      { state: "ready", checkAt: after },
      ...[
        "yesterday",
        "2026",
        "2099-02-31T12:00:00Z",
        "2099-11-31T12:00:00Z",
        before,
        new Date(now).toISOString(),
      ].map((checkAt) => ({ state: "waiting", checkAt })),
    ])
      assert.ok(check(issue, { ...waiting, resume }).length);
  }
});
test("a linked PR cannot mask missing execution, published results and failed checks remain visible", (t) => {
  const dir = fixture(t);
  const ref = {
    number: 1,
    repository: { owner: { login: "cod-editor" }, name: "cod" },
  };
  const gate = {
    workflowName: "Check",
    name: "e2e",
    status: "COMPLETED",
    conclusion: "SUCCESS",
  };
  const check = (change = {}, status = "In progress") =>
    hook(stop, dir, (args) =>
      args[0] === "api"
        ? [page([item(1, status, active.names)])]
        : [
            {
              number: 100,
              closingIssuesReferences: [ref],
              statusCheckRollup: [gate],
              ...change,
            },
          ],
    );
  for (const status of [
    "In progress",
    "In review",
    "In Progress",
    "In Review",
  ]) {
    const { reason } = check({}, status);
    assert.match(reason, /Check passed on PR #100/);
    assert.match(reason, /Reconcile active #1/);
  }
  assert.match(
    check({ statusCheckRollup: [{ ...gate, conclusion: "FAILURE" }] }).reason,
    /Check needs attention on PR #100/,
  );
  for (const statusCheckRollup of [
    [],
    null,
    [{ ...gate, status: "IN_PROGRESS" }],
    [{ ...gate, conclusion: "SKIPPED" }],
  ])
    assert.match(check({ statusCheckRollup }).reason, /Reconcile active #1/);
  assert.match(check({ isDraft: true }).reason, /Reconcile active #1/);
  assert.match(
    check({ closingIssuesReferences: [] }).reason,
    /Reconcile active #1/,
  );
  writeFileSync(
    path.join(dir, "continuation.json"),
    JSON.stringify({
      paused: false,
      checkpoints: [
        {
          ...waiting,
          resume: { ...waiting.resume, checkAt: "2099-01-01T00:00:00Z" },
        },
      ],
    }),
  );
  const running = {
    workflowName: "Check",
    name: "Service tests",
    status: "IN_PROGRESS",
  };
  for (const status of ["In progress", "In review"])
    assert.deepEqual(check({ statusCheckRollup: [running] }, status), {});
  assert.match(
    check({ statusCheckRollup: [{ ...running, workflowName: "Other" }] })
      .reason,
    /Verify active wait #1/,
  );
  assert.equal(check().reason.includes("Verify active wait"), false);
});
test("failure, incomplete pagination and missing project access stay visible and retry on the next event", (t) => {
  const dir = fixture(t);
  for (const run of [
    () => {
      throw new Error("private prompt");
    },
    () => [],
    () => [page([], true)],
    () => [{ errors: [{ message: "private prompt" }] }],
    () => [page([{ ...item(4), number: "injected" }])],
  ]) {
    const result = hook(stop, dir, run);
    assert.match(result.reason, /Board check unavailable/);
    assert.doesNotMatch(result.reason, /private prompt|injected/);
    assert.deepEqual(hook({ ...stop, stop_hook_active: true }, dir, run), {});
  }
  const result = hook(stop, dir, (args) => {
    if (args[0] === "pr") throw new Error("offline");
    return [page([item(3), item(4, "In Progress")])];
  });
  assert.match(result.reason, /PR check unavailable.*Todo #3/);
  assert.deepEqual(
    hook(stop, dir, () => [page([])]),
    {},
  );
});
test("a pause applied during a scan takes precedence", (t) => {
  const dir = fixture(t);
  assert.deepEqual(
    hook(stop, dir, () => {
      writeFileSync(
        path.join(dir, "continuation.json"),
        JSON.stringify({ ...local, paused: true }),
      );
      return [page([item(1)])];
    }),
    {},
  );
});
test("CLI uses only gh with the bound local or Linux state, no timer, mailbox or transcript output", (t) => {
  const dir = fixture(t);
  const bin = path.join(dir, "gh");
  writeFileSync(
    bin,
    `#!${process.execPath}
 if(process.argv[2]!=="api")process.exit(2);
 process.stdout.write(JSON.stringify(${JSON.stringify([page([item(7)])])}));
`,
    { mode: 0o700 },
  );
  const initial = readdirSync(dir);
  const run = (input) =>
    JSON.parse(
      execFileSync(process.execPath, [require.resolve("./hook.cjs"), dir], {
        cwd: dir,
        input,
        env: { PATH: dir },
      }),
    );
  assert.deepEqual(run("bad input"), {});
  assert.match(
    run(JSON.stringify(submit)).hookSpecificOutput.additionalContext,
    /Todo #7/,
  );
  assert.match(
    run(JSON.stringify(stop)).reason,
    /^Internal Cod Teamlead queue context.*Todo #7/,
  );
  assert.deepEqual(readdirSync(dir), initial);
  assert.deepEqual(
    JSON.parse(readFileSync(path.join(dir, "continuation.json"))),
    local,
  );
});

test("missing or invalid checkpoints cannot silently hide work on a bound thread", (t) => {
  const dir = fixture(t);
  const file = path.join(dir, "continuation.json");
  rmSync(file);
  for (const content of [
    undefined,
    "invalid",
    "{}",
    '{"paused":false,"checkpoints":[null]}',
  ]) {
    if (content) writeFileSync(file, content);
    assert.match(
      hook(stop, dir, () => [page([item(8)])]).reason,
      /invalid local checkpoints.*Todo #8/,
    );
  }
});

test("missing board items and blank statuses stay visible on prompt and stop unless explicitly paused", (t) => {
  const dir = fixture(t, {
    paused: false,
    checkpoints: [
      { issue: 5, paused: true },
      { issue: 6, paused: "false" },
    ],
  });
  const unlisted = (number, names) => {
    const row = item(number, "Todo", names);
    row.projectItems.nodes.pop();
    return row;
  };
  const run = ([op]) =>
    op === "api"
      ? [
          page([
            unlisted(2),
            item(3, null),
            unlisted(4, ["in-progress"]),
            unlisted(5),
            item(6),
          ]),
        ]
      : [];
  const text = hook(submit, dir, run).hookSpecificOutput.additionalContext;
  for (const number of [2, 3, 4])
    assert.ok(text.includes("Verify board status #" + number));
  assert.doesNotMatch(text, /Reconcile active|Verify owner|label|PR check/);
  assert.match(text, /Todo #6/);
  assert.doesNotMatch(text, /#5/);
  assert.deepEqual(hook(stop, dir, run), { decision: "block", reason: text });
});

test("the project controls Deferred and Blocked even with a different native status or old labels", (t) => {
  const dir = fixture(t);
  const check = (labels) =>
    hook(stop, dir, ([op]) => {
      assert.equal(op, "api");
      return [
        page(
          ["Todo", "Blocked", "Deferred", "Done"].map((status, i) => ({
            ...item(i + 1, status, labels),
            status: { name: "In progress" },
          })),
        ),
      ];
    });
  const result = check([]);
  assert.match(result.reason, /Todo #1.*Recheck blocker #2/);
  assert.doesNotMatch(result.reason, /#3|#4|label|PR check/);
  assert.deepEqual(check(["in-progress", "bug", "agent: Mira"]), result);
});
