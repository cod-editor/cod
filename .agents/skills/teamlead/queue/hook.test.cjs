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

const { monitor } = require("./monitor.cjs");
const linuxOnly = { skip: process.platform !== "linux" };
function bound(t) {
  const dir = fixture(t);
  const id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  writeFileSync(path.join(dir, "target-conversation"), id);
  const chat = {
    id,
    nativeId: thread,
    provider: "codex",
    status: "ready",
    pendingPermissions: [],
  };
  const posts = [];
  const command = (args) => {
    assert.equal(args[2], id);
    if (args[0] === "inspect") return chat;
    assert.deepEqual(args.slice(0, -1), [
      "send-tool-result",
      "--id",
      id,
      "--name",
      "teamlead_queue",
      "--output",
    ]);
    posts.push(args.at(-1));
    return { id, status: "accepted", nativeTurnId: "turn-" + posts.length };
  };
  return { dir, chat, posts, command };
}

test(
  "idle monitor retains only current cues across process restarts",
  linuxOnly,
  (t) => {
    const { dir, chat } = bound(t);
    const cli = path.join(dir, "cli.cjs");
    const calls = path.join(dir, "calls");
    const board = path.join(dir, "board");
    writeFileSync(
      path.join(dir, "gh"),
      '#!/bin/sh\ncat "$COD_DATA_DIR/board"\n',
      { mode: 0o700 },
    );
    writeFileSync(
      cli,
      `
    const [noun,op,flag,id,...args]=process.argv.slice(2);
    const chat=${JSON.stringify(chat)};
    if(noun!=="conversation" || flag!=="--id" || id!==chat.id) process.exit(1);
    if(op==="inspect")console.log(JSON.stringify(chat));
    else if(op==="send-tool-result"){
      require("node:fs").appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+"\\n");
      console.log(JSON.stringify({id,status:"accepted",nativeTurnId:"turn-1"}));
    }else process.exit(1);
  `,
    );
    const run = (...items) => {
      writeFileSync(board, JSON.stringify([page(items)]));
      execFileSync(
        process.execPath,
        [path.join(__dirname, "monitor.cjs"), dir],
        {
          env: {
            PATH: dir + ":/usr/bin:/bin",
            COD_DATA_DIR: dir,
            COD_SOCKET_PATH: path.join(dir, "invented.sock"),
            COD_CLI_PATH: cli,
            COD_NODE_PATH: process.execPath,
          },
        },
      );
    };
    run(item(1), item(2, "Deferred"));
    run(item(2, "Deferred"), item(1));
    run(item(1), item(3));
    run();
    run(item(1));
    const posts = readFileSync(calls, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      posts.map((args) => args[3].match(/Todo #\d+/g)),
      [["Todo #1"], ["Todo #3"], ["Todo #1"]],
    );
    assert.deepEqual(posts[0].slice(0, 3), [
      "--name",
      "teamlead_queue",
      "--output",
    ]);
  },
);

test(
  "busy, paused, switched and uncertain owners never receive a replay",
  linuxOnly,
  (t) => {
    const { dir, chat, command, posts } = bound(t);
    const run = () => [page([item(1)])];
    for (const change of [
      { status: "working" },
      { turns: [{}] },
      { pendingPermissions: [{}] },
      { queuedMessages: [{}] },
      { transfer: {} },
      { handoffTerminalId: "terminal" },
    ])
      monitor(dir, run, () => ({ ...chat, ...change }));
    assert.throws(
      () => monitor(dir, run, () => ({ ...chat, nativeId: "other" })),
      /wrong controller/,
    );
    assert.throws(
      () =>
        monitor(
          dir,
          () => {
            throw Error("offline");
          },
          command,
        ),
      /offline/,
    );
    const checkpoints = path.join(dir, "continuation.json");
    monitor(dir, run, () => {
      writeFileSync(checkpoints, JSON.stringify({ ...local, paused: true }));
      return chat;
    });
    writeFileSync(
      checkpoints,
      JSON.stringify({
        paused: false,
        checkpoints: [{ issue: 1, paused: true }],
      }),
    );
    monitor(dir, run, command);
    assert.equal(posts.length, 0);
    writeFileSync(checkpoints, JSON.stringify(local));
    assert.throws(
      () =>
        monitor(dir, run, (args) => {
          if (args[0] === "inspect") {
            monitor(dir, run, command);
            return chat;
          }
          command(args);
          return { status: "accepted", id: chat.id };
        }),
      /unverified receipt/,
    );
    assert.throws(() => monitor(dir, run, command), /unverified receipt/);
    assert.equal(posts.length, 1);
  },
);

test(
  "a new PR head or later due follow-up re-arms matching cues",
  linuxOnly,
  (t) => {
    const { dir, command, posts } = bound(t);
    let head = "abc";
    const run = (args) =>
      args[0] === "api"
        ? [
            page([
              item(1, "In review", active.names),
              item(2, "Blocked", active.names),
            ]),
          ]
        : [
            {
              number: 3,
              headRefOid: head,
              closingIssuesReferences: [
                {
                  number: 1,
                  repository: { owner: { login: "cod-editor" }, name: "cod" },
                },
              ],
              statusCheckRollup: [
                {
                  workflowName: "Check",
                  name: "e2e",
                  status: "COMPLETED",
                  conclusion: "SUCCESS",
                },
              ],
            },
          ];
    monitor(dir, run, command);
    head = "def";
    monitor(dir, run, command);
    writeFileSync(
      path.join(dir, "continuation.json"),
      JSON.stringify({ ...local, checkpoints: [{ ...waiting, issue: 2 }] }),
    );
    monitor(dir, run, command);
    assert.equal(posts.length, 3);
    assert.match(posts[1], /Check passed on PR #3/);
    assert.match(posts[2], /Recheck blocker #2/);
  },
);

test("only explicit ready intake cues the bound thread, without private text", (t) => {
  const dir = fixture(t);
  const file = path.join(dir, "intake.md");
  const empty = () => [page([])];
  const quiet =
    "- private notes\n- [waiting] private decision\n- [paused] private task\n- [ready] \n- quote - [ready] private";
  writeFileSync(file, quiet);
  assert.deepEqual(hook(stop, dir, empty), {});
  writeFileSync(
    file,
    quiet + "\n- [ready] private task\n- [ready] private second",
  );
  const result = hook(stop, dir, empty);
  assert.equal(result.decision, "block");
  assert.doesNotMatch(result.reason, /private/);
  assert.equal(result.reason.match(/Review ready local intake/g).length, 1);
  assert.equal(
    hook(submit, dir, empty).hookSpecificOutput.additionalContext,
    result.reason,
  );
  for (const event of [
    { ...stop, stop_hook_active: true },
    { ...stop, agent_id: "child" },
    { ...stop, session_id: "21111111-2222-3333-4444-555555555555" },
  ])
    assert.deepEqual(hook(event, dir, empty), {});
  assert.deepEqual(
    hook(stop, dir, () => {
      writeFileSync(file, quiet);
      return empty();
    }),
    {},
  );
});

test(
  "ready intake and unclaimed work retry independently only while idle and due",
  linuxOnly,
  (t) => {
    const { dir, command, posts, chat } = bound(t);
    let time = now;
    t.mock.method(Date, "now", () => time);
    const intake = path.join(dir, "intake.md");
    const receipt = path.join(dir, "monitor.json");
    const checkpoints = path.join(dir, "continuation.json");
    let items = [];
    const run = (args) => (args[0] === "api" ? [page(items)] : []);
    const tick = () => monitor(dir, run, command);
    writeFileSync(intake, "- [ready] private\n");
    monitor(dir, run, () => {
      writeFileSync(intake, "- [paused] private");
      return chat;
    });
    tick();
    assert.equal(posts.length, 0);
    writeFileSync(intake, "- [ready] private");
    tick();
    tick();
    assert.equal(posts.length, 1);
    assert.match(posts[0], /Review ready local intake/);
    assert.doesNotMatch(posts[0] + readFileSync(receipt, "utf8"), /private/);
    time += 5 * 60000;
    items = [
      item(1),
      item(2, "In progress", active.names),
      item(3, "In progress", active.names),
      item(4),
    ];
    writeFileSync(
      checkpoints,
      JSON.stringify({
        ...local,
        checkpoints: [
          {
            issue: 2,
            owner: "Mira",
            resume: { ...waiting.resume, state: "ready" },
          },
          {
            issue: 3,
            owner: "Mira",
            resume: { ...waiting.resume, state: "working", checkAt: before },
          },
          { issue: 4, paused: true },
        ],
      }),
    );
    tick();
    assert.equal(posts.length, 2);
    time += 25 * 60000 - 1;
    tick();
    assert.equal(posts.length, 2);
    time++;
    monitor(dir, run, () => ({ ...chat, status: "working" }));
    assert.equal(posts.length, 2);
    tick();
    assert.match(posts[2], /Review ready local intake/);
    assert.doesNotMatch(posts[2], /#/);
    rmSync(intake);
    time += 5 * 60000;
    tick();
    for (const post of [posts[1], posts[3]]) {
      assert.match(post, /Todo #1/);
      assert.match(post, /Reconcile active #2/);
      assert.match(post, /Reconcile active #3/);
      assert.doesNotMatch(post, /intake|#4/);
    }
    items = [];
    tick();
    assert.deepEqual(JSON.parse(readFileSync(receipt)).cues, []);
    time += 60 * 60000;
    tick();
    assert.equal(posts.length, 4);
  },
);

test(
  "linked running checks and paused intake suppress repeats beyond the deadline",
  linuxOnly,
  (t) => {
    const { dir, command, posts } = bound(t);
    let time = now;
    t.mock.method(Date, "now", () => time);
    const intake = path.join(dir, "intake.md");
    writeFileSync(intake, "- [ready] private");
    const run = (args) =>
      args[0] === "api"
        ? [page([item(1, "In progress", active.names)])]
        : [
            {
              number: 2,
              headRefOid: "abc",
              closingIssuesReferences: [
                {
                  number: 1,
                  repository: { name: "cod", owner: { login: "cod-editor" } },
                },
              ],
              statusCheckRollup: [
                {
                  workflowName: "Check",
                  name: "Fast checks",
                  status: "IN_PROGRESS",
                },
              ],
            },
          ];
    monitor(dir, run, command);
    writeFileSync(intake, "- [paused] private");
    time += 60 * 60000;
    monitor(dir, run, command);
    assert.equal(posts.length, 1);
    assert.match(posts[0], /Reconcile active #1/);
    assert.equal(
      JSON.parse(readFileSync(path.join(dir, "monitor.json"))).nativeTurnId,
      "turn-1",
    );
  },
);

const { intake, promptCue, uuid } = require("./intake.cjs");
const human = { ...submit, turn_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" };
const emptyBoard = () => [page([])];
function list(dir) {
  return intake(dir, []).map((line) => {
    const [when, id] = line.split(" ");
    assert.ok(Number.isFinite(Date.parse(when)));
    assert.ok(uuid.test(id));
    return id;
  });
}

test("unanswered question and same-turn steer survive separately before the board is read", (t) => {
  const dir = fixture(t);
  const question = "Why does the release action cover the selector?";
  const first = hook({ ...human, prompt: question }, dir, () => {
    assert.equal(list(dir).length, 1);
    throw Error("offline");
  });
  assert.match(
    first.hookSpecificOutput.additionalContext,
    /Review pending prompts.*Board check unavailable/,
  );
  const [id] = list(dir);
  assert.throws(() => intake(dir, ["done", id], human.turn_id));
  hook({ ...human, prompt: "Just discussing this for now" }, dir, emptyBoard);
  const both = list(dir);
  assert.equal(both.length, 2);
  assert.throws(() => intake(dir, ["done", id, "../continuation.json"]));
  assert.deepEqual(list(dir), both);
  intake(dir, ["done", id]);
  assert.equal(hook(stop, dir, emptyBoard).decision, "block");
  assert.deepEqual(
    hook({ ...stop, stop_hook_active: true }, dir, emptyBoard),
    {},
  );
  const [next] = list(dir);
  assert.notEqual(next, id);
  for (const name of readdirSync(dir).filter((n) => n.startsWith("prompt-"))) {
    assert.equal(readFileSync(path.join(dir, name), "utf8"), "");
  }
  assert.ok(!JSON.stringify(first).includes(question));
  intake(dir, ["done", next]);
  assert.deepEqual(hook(stop, dir, emptyBoard), {});
});

test(
  "interrupted prompt wakes an idle owner once and never creates a new prompt on Stop",
  linuxOnly,
  (t) => {
    const { dir, command, posts, chat } = bound(t);
    const tick = () => monitor(dir, emptyBoard, command);
    hook(human, dir, emptyBoard);
    monitor(dir, emptyBoard, () => ({ ...chat, status: "working" }));
    assert.equal(posts.length, 0);
    tick();
    tick();
    assert.equal(posts.length, 1);
    assert.ok(posts[0].includes(promptCue));
    assert.ok(!posts[0].includes(human.prompt));
    const [first] = list(dir);
    hook(stop, dir, emptyBoard);
    assert.deepEqual(list(dir), [first]);
    hook(human, dir, emptyBoard);
    intake(dir, ["done", first]);
    tick();
    tick();
    assert.equal(posts.length, 2);
    intake(dir, ["done", ...list(dir)]);
    tick();
    assert.equal(posts.length, 2);
  },
);

test(
  "paused, subagent, unbound and deferred prompts cannot wake the queue",
  linuxOnly,
  (t) => {
    const { dir, command, posts } = bound(t);
    const pause = (paused) =>
      writeFileSync(
        path.join(dir, "continuation.json"),
        JSON.stringify({ ...local, paused }),
      );
    pause(true);
    hook(human, dir, emptyBoard);
    pause(false);
    hook({ ...human, agent_id: "child" }, dir, emptyBoard);
    hook({ ...human, session_id: human.turn_id }, dir, emptyBoard);
    assert.deepEqual(list(dir), []);
    hook({ ...human, prompt: "Pause this request" }, dir, emptyBoard);
    pause(true);
    monitor(dir, emptyBoard, command);
    assert.deepEqual(hook(stop, dir, emptyBoard), {});
    intake(dir, ["done", ...list(dir)]);
    pause(false);
    monitor(dir, emptyBoard, command);
    assert.equal(posts.length, 0);
  },
);

test(
  "lost checkpoints leave pending prompt visible and prevent idle sends",
  linuxOnly,
  (t) => {
    const { dir, command, posts } = bound(t);
    rmSync(path.join(dir, "continuation.json"));
    hook(human, dir, emptyBoard);
    assert.equal(list(dir).length, 1);
    assert.match(
      hook(stop, dir, emptyBoard).reason,
      /Review pending prompts.*invalid local checkpoints/,
    );
    assert.throws(
      () => monitor(dir, emptyBoard, command),
      /invalid checkpoints/,
    );
    assert.equal(posts.length, 0);
  },
);
