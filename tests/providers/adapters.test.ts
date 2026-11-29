import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  createCodexAdapter,
  createKimiAdapter,
} from "../../src/providers/index.ts";
import { nativeModels } from "../../src/providers/claude-adapter.ts";
import { codexHistoryPage } from "../../src/providers/codex-history.ts";
import { RpcTransport } from "../../src/providers/transport.ts";
import type {
  AdapterOptions,
  ProviderEvent,
  ProviderId,
} from "../../src/providers/types.ts";
const fixture = fileURLToPath(new URL("./fake-provider.mjs", import.meta.url));
function setup(
  provider: ProviderId,
  mode = "normal",
  options: Pick<AdapterOptions, "turnTimeoutMs"> = { turnTimeoutMs: 2000 },
) {
  const events: ProviderEvent[] = [];
  const adapter = (
    provider === "codex" ? createCodexAdapter : createKimiAdapter
  )({
    cwd: process.cwd(),
    executable: process.execPath,
    args: [fixture, provider, mode],
    requestTimeoutMs: 500,
    ...options,
    onEvent: (event) => events.push(event),
  });
  return { adapter, events };
}
async function until(predicate: () => boolean) {
  const end = Date.now() + 1500;
  while (!predicate()) {
    if (Date.now() > end) throw new Error("Expected event was not delivered");
    await delay(5);
  }
}
for (const provider of ["codex", "kimi"] as const) {
  test(`${provider}: native identity, routed text/tools, discovery and completion`, async () => {
    const { adapter, events } = setup(provider);
    try {
      assert.equal((await adapter.create()).nativeId, `${provider}-native`);
      assert.equal(
        (await adapter.discover())[0].nativeId,
        `${provider}-native`,
      );
      assert.equal((await adapter.send("invented prompt")).status, "completed");
      assert.deepEqual(
        events
          .filter((e) => e.type === "text")
          .map((e) => e.type === "text" && e.text),
        ["hello"],
      );
      assert.ok(events.some((e) => e.type === "tool"));
      assert.equal(events.filter((e) => e.type === "completed").length, 1);
      await assert.rejects(adapter.create(), /already/i);
    } finally {
      await adapter.dispose();
    }
  });
  test(`${provider}: permissions require explicit valid answers and foreign requests are rejected`, async () => {
    const { adapter, events } = setup(provider, "approval");
    try {
      await adapter.create();
      const turn = adapter.send("invented approval");
      await until(() => events.some((e) => e.type === "permission"));
      const permission = events.find((e) => e.type === "permission");
      assert.ok(permission?.type === "permission");
      assert.equal(events.filter((e) => e.type === "permission").length, 1);
      await assert.rejects(
        adapter.permission(permission.requestId, "invented-invalid"),
        /option/i,
      );
      const deny = permission.options.find((o) => o.kind === "reject_once");
      assert.ok(deny);
      await adapter.permission(permission.requestId, deny.id);
      await turn;
      assert.ok(events.some((e) => e.type === "text" && e.text === "DENIED"));
      await assert.rejects(
        adapter.permission(permission.requestId, deny.id),
        /permission/i,
      );
    } finally {
      await adapter.dispose();
    }
  });
  test(`${provider}: cancellation preserves controller and forbids overlapping sends`, async () => {
    const { adapter, events } = setup(provider, "cancel");
    try {
      await adapter.create();
      const turn = adapter.send("long invented turn");
      await until(() => events.some((e) => e.type === "text"));
      await assert.rejects(adapter.send("overlap"), /active/i);
      await assert.rejects(adapter.getOptions(), { code: "busy" });
      await assert.rejects(
        adapter.setOption({ option: "model", value: "unused" }),
        { code: "busy" },
      );
      await adapter.cancel();
      assert.equal((await turn).status, "cancelled");
    } finally {
      await adapter.dispose();
    }
  });
  test(`${provider}: dispose rejects active work and is idempotent`, async () => {
    const { adapter, events } = setup(provider, "dispose");
    await adapter.create();
    const turn = adapter.send("pending");
    const rejected = assert.rejects(turn, /closed|disposed/i);
    await until(() => events.some((e) => e.type === "text"));
    await adapter.dispose();
    await rejected;
    await adapter.dispose();
    await assert.rejects(adapter.send("after close"), /closed|disposed/i);
  });
  for (const mode of ["malformed", "exit", "timeout", "oversized"])
    test(`${provider}: ${mode} fails initialization without hanging`, async () => {
      const { adapter } = setup(provider, mode);
      try {
        await assert.rejects(adapter.create());
      } finally {
        await adapter.dispose();
      }
    });
  for (const mode of ["rpc-error", "crash-turn"])
    test(`${provider}: ${mode} rejects active work`, async () => {
      const { adapter, events } = setup(provider, mode);
      try {
        await adapter.create();
        await assert.rejects(adapter.send("test"));
        assert.ok(events.some((e) => e.type === "error"));
      } finally {
        await adapter.dispose();
      }
    });
  test(`${provider}: resume keeps native ID and supplies native history`, async () => {
    const { adapter, events } = setup(provider);
    try {
      assert.equal(
        (await adapter.resume(`${provider}-native`)).nativeId,
        `${provider}-native`,
      );
      assert.ok(
        events.some((e) =>
          provider === "codex"
            ? e.type === "history"
            : e.type === "text" && e.replay,
        ),
      );
    } finally {
      await adapter.dispose();
    }
  });
}
test("Codex history page timeout keeps the bound controller available", async () => {
  const { adapter, events } = setup("codex", "no-history-ack");
  try {
    await adapter.resume("codex-native");
    assert.ok(adapter.earlierHistory);
    await assert.rejects(
      adapter.earlierHistory(JSON.stringify({ turn: "invented-page" })),
      /Provider request timed out: thread\/turns\/list/,
    );
    assert.equal(events.filter((e) => e.type === "error").length, 0);
    assert.equal(
      (await adapter.send("invented follow-up")).status,
      "completed",
    );
  } finally {
    await adapter.dispose();
  }
});

test("Codex resume rejects substituted native identity", async () => {
  const { adapter } = setup("codex", "wrong-id");
  try {
    await assert.rejects(adapter.resume("codex-native"), /identity/i);
  } finally {
    await adapter.dispose();
  }
});

for (const provider of ["codex", "kimi"] as const) {
  for (const mode of ["split", "unmatched", "stderr"])
    test(`${provider}: ${mode} cannot contaminate protocol responses`, async () => {
      const { adapter, events } = setup(provider, mode);
      try {
        await adapter.create();
        assert.equal((await adapter.send("invented")).status, "completed");
        assert.deepEqual(
          events
            .filter((e) => e.type === "text")
            .map((e) => e.type === "text" && e.text),
          ["hello"],
        );
      } finally {
        await adapter.dispose();
      }
    });
}
test("Codex cancellation requested before turn acceptance is delivered after native identity arrives", async () => {
  const { adapter } = setup("codex", "early-cancel");
  try {
    await adapter.create();
    const turn = adapter.send("invented");
    await adapter.cancel();
    assert.equal((await turn).status, "cancelled");
  } finally {
    await adapter.dispose();
  }
});
test("Subscriptions may detach and throwing consumers cannot break protocol progress", async () => {
  const { adapter } = setup("codex");
  let detachedEvents = 0;
  const detach = adapter.subscribe(() => detachedEvents++);
  detach();
  adapter.subscribe(() => {
    throw new Error("invented UI failure");
  });
  try {
    await adapter.create();
    await adapter.send("invented");
    assert.equal(detachedEvents, 0);
  } finally {
    await adapter.dispose();
  }
});

for (const provider of ["codex", "kimi"] as const) {
  test(`${provider}: stale permission answer cannot target a resumed controller`, async () => {
    const first = setup(provider, "approval");
    let oldRequestId: string;
    let nativeId: string;
    try {
      nativeId = (await first.adapter.create()).nativeId;
      const oldTurn = first.adapter.send("old permission");
      const disposedTurn = assert.rejects(oldTurn, /disposed/i);
      await until(() =>
        first.events.some((event) => event.type === "permission"),
      );
      const oldPermission = first.events.find(
        (event) => event.type === "permission",
      );
      assert.ok(oldPermission?.type === "permission");
      oldRequestId = oldPermission.requestId;
      await first.adapter.dispose();
      await disposedTurn;
    } finally {
      await first.adapter.dispose();
    }
    const second = setup(provider, "approval");
    try {
      await second.adapter.resume(nativeId);
      const newTurn = second.adapter.send("new permission");
      // Attach a rejection handler immediately so failure cleanup cannot leak it.
      const settledTurn = newTurn.then(
        (outcome) => ({ outcome }),
        (error: unknown) => ({ error }),
      );
      await until(() =>
        second.events.some((event) => event.type === "permission"),
      );
      const current = second.events.find(
        (event) => event.type === "permission",
      );
      assert.ok(current?.type === "permission");
      const allow = current.options.find(
        (option) => option.kind === "allow_once",
      );
      const deny = current.options.find(
        (option) => option.kind === "reject_once",
      );
      assert.ok(allow && deny);
      await assert.rejects(
        second.adapter.permission(oldRequestId, allow.id),
        /permission/i,
      );
      assert.notEqual(current.requestId, oldRequestId);
      assert.equal(
        second.events.filter((event) => event.type === "permission-resolved")
          .length,
        0,
      );
      await second.adapter.permission(current.requestId, deny.id);
      const result = await settledTurn;
      assert.ok("outcome" in result);
      assert.equal(result.outcome.status, "completed");
      assert.ok(
        second.events.some(
          (event) => event.type === "text" && event.text === "DENIED",
        ),
      );
      assert.equal(
        second.events.some(
          (event) => event.type === "text" && event.text === "ALLOWED",
        ),
        false,
      );
    } finally {
      await second.adapter.dispose();
    }
  });
}

for (const provider of ["codex", "kimi"] as const) {
  test(
    `${provider}: dispose terminates its tool group after the controller exits`,
    { skip: process.platform === "win32" },
    async () => {
      const { adapter } = setup(provider, "owned-child");
      let toolPid: number | undefined;
      try {
        const conversation = await adapter.create();
        const metadata = conversation.metadata as {
          thread?: { toolPid: number };
          toolPid?: number;
        };
        toolPid = metadata.thread?.toolPid ?? metadata.toolPid;
        assert.ok(toolPid && toolPid !== process.pid);
        process.kill(toolPid, 0);
        await adapter.dispose();
        await until(() => {
          try {
            process.kill(toolPid!, 0);
            return false;
          } catch (error) {
            return (error as NodeJS.ErrnoException).code === "ESRCH";
          }
        });
      } finally {
        await adapter.dispose();
        // A red regression must also clean up the exact tool PID it created.
        if (toolPid) {
          try {
            process.kill(toolPid, "SIGKILL");
          } catch {}
        }
      }
    },
  );
}

for (const provider of ["codex", "kimi"] as const) {
  for (const resume of [false, true]) {
    test(`${provider}: ${resume ? "resume" : "create"} does not inject Cod MCP configuration`, async () => {
      const { mkdtemp, readFile, rm } = await import("node:fs/promises");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const dir = await mkdtemp(join(tmpdir(), "cod-provider-contract-"));
      const log = join(dir, "requests.jsonl");
      const adapter = (
        provider === "codex" ? createCodexAdapter : createKimiAdapter
      )({
        cwd: process.cwd(),
        executable: process.execPath,
        args: [fixture, provider, "normal", log],
      });
      try {
        if (resume) await adapter.resume(`${provider}-native`);
        else await adapter.create();
        const messages = (await readFile(log, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        const method =
          provider === "codex"
            ? resume
              ? "thread/resume"
              : "thread/start"
            : resume
              ? "session/load"
              : "session/new";
        const expected: Record<string, unknown> = { cwd: process.cwd() };
        if (provider === "codex") {
          if (resume) {
            expected.threadId = `${provider}-native`;
            expected.excludeTurns = true;
          } else expected.ephemeral = false;
        } else {
          expected.mcpServers = [];
          if (resume) expected.sessionId = `${provider}-native`;
        }
        assert.deepEqual(
          messages.find((message) => message.method === method).params,
          expected,
        );
      } finally {
        await adapter.dispose();
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
}

for (const provider of ["codex", "kimi"] as const) {
  test(`${provider}: image-only prompt crosses native subprocess protocol`, async () => {
    const { adapter } = setup(provider, "images");
    try {
      await adapter.create();
      assert.equal(
        (
          await adapter.send("", [
            { mimeType: "image/png", data: "aW52ZW50ZWQ=", reference: 3 },
          ])
        ).status,
        "completed",
      );
    } finally {
      await adapter.dispose();
    }
  });
}

test("Codex exposes explicit native commentary/partial/final metadata without duplicating deltas", async () => {
  const { adapter, events } = setup("codex", "phases");
  try {
    await adapter.create();
    await adapter.send("fixture phases");
    const metadata = events.filter((event) => event.type === "message-meta");
    assert.deepEqual(
      metadata.map((event) => event.phase),
      ["commentary", "commentary", "partial", "partial", "final", "final"],
    );
    assert.equal(
      metadata.find((event) => event.itemId === "partial" && event.text)
        ?.interactive,
      true,
    );
    assert.deepEqual(
      events
        .filter((event) => event.type === "text")
        .map((event) => event.text),
      ["Checking files", "Progress so far", "Finished"],
    );
  } finally {
    await adapter.dispose();
  }
});

test("Codex accepts queued turns while idle, routes their input and output once", async () => {
  const { adapter, events } = setup("codex", "external");
  try {
    await adapter.resume("codex-native");
    await until(() => events.some((e) => e.type === "completed"));
    assert.equal(events.filter((e) => e.type === "turn-started").length, 1);
    assert.deepEqual(
      events.filter((e) => e.type === "text").map((e) => [e.role, e.text]),
      [
        ["user", "Job finished"],
        ["assistant", "Queue received"],
      ],
    );
    assert.equal(events.filter((e) => e.type === "tool").length, 1);
    assert.equal(events.filter((e) => e.type === "completed").length, 1);
    assert.equal(
      events.filter((e) => e.type === "state").at(-1)?.state,
      "ready",
    );
    assert.equal(
      (await adapter.send("ordinary follow-up")).status,
      "completed",
    );
  } finally {
    await adapter.dispose();
  }
});

for (const mode of [
  "external-cancel",
  "external-approval",
  "external-failed",
]) {
  test(`Codex queued turn supports ${mode}`, async () => {
    const { adapter, events } = setup("codex", mode);
    try {
      await adapter.create();
      await until(() => events.some((e) => e.type === "turn-started"));
      if (mode === "external-cancel") {
        await assert.rejects(adapter.send("overlap"), /active/i);
        await adapter.cancel();
      } else if (mode === "external-approval") {
        await until(() => events.some((e) => e.type === "permission"));
        const permission = events.find((e) => e.type === "permission")!;
        await adapter.permission(permission.requestId, "deny");
      }
      await until(() =>
        events.some(
          (e) =>
            e.type === (mode === "external-failed" ? "error" : "completed"),
        ),
      );
      if (mode === "external-cancel")
        assert.equal(
          events.find((e) => e.type === "completed")?.outcome.status,
          "cancelled",
        );
    } finally {
      await adapter.dispose();
    }
  });
}

for (const origin of ["composer", "native queue", "tool result"] as const) {
  test(`Codex ${origin} turns remain attached past one hour`, async ({
    mock,
  }) => {
    const { adapter, events } = setup(
      "codex",
      origin === "native queue" ? "external-approval" : "approval",
      {},
    );
    let sent: ReturnType<typeof adapter.send> | undefined;
    try {
      await adapter.create();
      mock.timers.enable({ apis: ["setTimeout"] });
      if (origin === "composer") {
        sent = adapter.send("invented long turn");
        void sent.catch(() => {});
      }
      if (origin === "tool result")
        assert.equal(
          await adapter.sendToolResult(
            { namespace: "", name: "fixture_check", output: "invented result" },
            false,
          ),
          "turn-1",
        );
      await until(() => events.some((e) => e.type === "permission"));
      const permission = events.find((e) => e.type === "permission")!;
      mock.timers.tick(60 * 60 * 1000 + 1);
      assert.equal(events.filter((e) => e.type === "error").length, 0);
      assert.equal(events.filter((e) => e.type === "completed").length, 0);
      await assert.rejects(adapter.send("overlap"), /active/i);
      await adapter.permission(permission.requestId, "deny");
      if (sent) assert.equal((await sent).status, "completed");
      await until(() => events.some((e) => e.type === "completed"));
      assert.deepEqual(
        events
          .filter((e) => e.type === "completed")
          .map((e) => e.outcome.status),
        ["completed"],
      );
      assert.deepEqual(
        events.filter((e) => e.type === "text").map((e) => e.text),
        origin === "native queue"
          ? ["Job finished", "Queue received"]
          : ["hello", "DENIED"],
      );
    } finally {
      mock.timers.reset();
      await adapter.dispose();
    }
  });
}

test("Codex still rejects unacknowledged composer and tool-result requests", async () => {
  for (const origin of ["composer", "tool result"] as const) {
    const { adapter, events } = setup("codex", "no-turn-ack", {});
    try {
      await adapter.create();
      const request =
        origin === "composer"
          ? adapter.send("invented awaiting acknowledgment")
          : adapter.sendToolResult(
              {
                namespace: "",
                name: "fixture_check",
                output: "invented result",
              },
              false,
            );
      await assert.rejects(
        request,
        origin === "composer"
          ? /Provider request timed out: turn\/start/
          : /Tool result delivery was not confirmed.*Provider request timed out: turn\/start/,
      );
      assert.equal(events.filter((e) => e.type === "error").length, 1);
      assert.equal(events.filter((e) => e.type === "completed").length, 0);
    } finally {
      await adapter.dispose();
    }
  }
});

test("Kimi empty native completion is an actionable failure rather than a successful answer", async () => {
  const { adapter, events } = setup("kimi", "empty-completion");
  try {
    await adapter.create();
    await assert.rejects(
      adapter.send("Invented status request"),
      /Kimi returned no response/,
    );
    assert.ok(
      events.some(
        (event) =>
          event.type === "error" && event.message.includes("account limits"),
      ),
    );
    assert.equal(
      events.filter((event) => event.type === "completed").length,
      0,
    );
  } finally {
    await adapter.dispose();
  }
});

for (const mode of ["large", "unicode", "overlong"])
  test(`Provider framing handles ${mode} fragmented lines and consecutive frames`, async () => {
    const notices: unknown[] = [];
    const failures: Error[] = [];
    const transport = new RpcTransport(
      {
        cwd: process.cwd(),
        executable: process.execPath,
        args: [
          "--input-type=module",
          "-e",
          `
        import { createInterface } from 'node:readline';
        createInterface({input:process.stdin}).on('line',async line=>{
          const request=JSON.parse(line);
          const mode=request.params.mode;
          if(mode==='overlong'){process.stdout.write('x'.repeat(4*1024*1024+1));return;}
          const text=mode==='large'?'x'.repeat(3*1024*1024):'Пример 🧭'.repeat(40);
          const wire=Buffer.from('\\n'+JSON.stringify({id:request.id,result:{text}})+'\\n'+JSON.stringify({method:'fixture/notice',params:{ok:true}})+'\\n');
          const step=mode==='unicode'?1:8191;
          for(let start=0;start<wire.length;start+=step){
            if(!process.stdout.write(wire.subarray(start,start+step))) await new Promise(resolve=>process.stdout.once('drain',resolve));
            if(mode==='unicode')await new Promise(resolve=>setImmediate(resolve));
          }
        });
      `,
        ],
        requestTimeoutMs: 5000,
      },
      "unused",
      [],
      (message) => notices.push(message),
      (error) => failures.push(error),
      () => {},
    );
    try {
      if (mode === "overlong") {
        await assert.rejects(
          transport.request("fixture/framing", { mode }),
          /line exceeded size limit/,
        );
        assert.ok(
          failures.some((error) =>
            error.message.includes("line exceeded size limit"),
          ),
        );
      } else {
        const result = (await transport.request("fixture/framing", {
          mode,
        })) as { text: string };
        assert.equal(
          result.text,
          mode === "large"
            ? "x".repeat(3 * 1024 * 1024)
            : "Пример 🧭".repeat(40),
        );
        await until(() => notices.length === 1);
        assert.equal(failures.length, 0);
      }
    } finally {
      await transport.close();
    }
  });

for (const mode of ["attachments", "text", "tool", "malformed", "over cap"]) {
  test(`Codex large notification framing bounds ${mode}`, async () => {
    const notices: string[] = [];
    const transport = new RpcTransport(
      {
        cwd: process.cwd(),
        executable: process.execPath,
        args: [
          "--input-type=module",
          "-e",
          `
        import { createInterface } from 'node:readline';
        createInterface({input:process.stdin}).on('line', line => {
          const {id, params: {mode}} = JSON.parse(line);
          const notify = (method, item) => JSON.stringify({
            method, params: {item, threadId: 'fixture-thread', turnId: 'fixture-turn'}
          });
          const frame = (payload) => process.stdout.write(payload + '\\n');
          const item = { type: 'userMessage', id: 'fixture-user', clientId: null, content: [] };
          if (mode === 'tool') {
            frame(notify('item/completed', {type: 'commandExecution', aggregatedOutput: 'x'.repeat(4 * 1024 * 1024)}));
          } else if (mode === 'text') {
            item.content.push({type: 'text', text: 'x'.repeat(4 * 1024 * 1024)});
            frame(notify('item/completed', item));
          } else {
            const imageSize = (mode === 'over cap' ? 25 : mode === 'malformed' ? 4 : 20) * 1024 * 1024;
            const url = 'data:image/png;base64,' + Buffer.alloc(imageSize).toString('base64');
            item.content.push({type: 'text', text: 'x'.repeat(1_000_000)}, {type: 'image', url});
            const wire = notify('item/started', item);
            if (mode === 'over cap') process.stdout.write(wire);
            else if (mode === 'malformed') frame(wire.slice(0, -1));
            else {
              process.stdout.write(wire.slice(0, 12));
              frame(wire.slice(12));
              frame(notify('item/completed', item));
              frame(JSON.stringify({id, result: 'fixture response'}));
            }
          }
        });
      `,
        ],
        requestTimeoutMs: 5000,
      },
      "codex",
      [],
      (message) => notices.push(message.method),
      () => {},
      () => {},
    );
    try {
      const request = transport.request("fixture/framing", { mode });
      if (mode === "attachments") {
        assert.equal(await request, "fixture response");
        assert.deepEqual(notices, ["item/started", "item/completed"]);
      } else {
        await assert.rejects(
          request,
          mode === "malformed"
            ? /Malformed provider protocol JSON/
            : /line exceeded size limit/,
        );
        assert.deepEqual(notices, []);
      }
    } finally {
      await transport.close();
    }
  });
}

test("An oversized Codex history reply leaves a parallel response and following notification intact", async () => {
  const notices: string[] = [];
  const failures: Error[] = [];
  const transport = new RpcTransport(
    {
      cwd: process.cwd(),
      executable: process.execPath,
      args: [
        "--input-type=module",
        "-e",
        `
        import { createInterface } from 'node:readline';
        let history;
        const reply = (id, result) => JSON.stringify({id, result}) + '\\n';
        createInterface({input:process.stdin}).on('line', line => {
          const request = JSON.parse(line);
          if (request.method === 'thread/turns/list') {
            history = request.id;
            return;
          }
          const oversized = reply(history, 'x'.repeat(4 * 1024 * 1024));
          process.stdout.write(oversized.slice(0, 2));
          setImmediate(() => process.stdout.write(
            oversized.slice(2) + reply(request.id, 'fixture response') +
              JSON.stringify({method:'fixture/notice', params:{}}) + '\\n'
          ));
        });
      `,
      ],
      requestTimeoutMs: 5000,
    },
    "unused",
    [],
    (message) => notices.push(message.method),
    (error) => failures.push(error),
    () => {},
  );
  try {
    const history = transport.request(
      "thread/turns/list",
      {},
      undefined,
      "history",
    );
    const parallel = transport.request("fixture/parallel", {});
    await assert.rejects(history, /saved Codex history item exceeds/);
    assert.equal(await parallel, "fixture response");
    await until(() => notices.includes("fixture/notice"));
    assert.deepEqual(failures, []);
  } finally {
    await transport.close();
  }
});

test("Codex history reduces pages, projects oversized images, and keeps unrelated output bounded", async () => {
  const failures: Error[] = [];
  const transport = new RpcTransport(
    {
      cwd: process.cwd(),
      executable: process.execPath,
      args: [
        "--input-type=module",
        "-e",
        `
          import { createInterface } from 'node:readline';
          createInterface({input: process.stdin}).on('line', line => {
            const {id, method, params} = JSON.parse(line);
            const turnId = 'fixture-turn';
            const img = 'data:image/png;base64,' + Buffer.alloc(20 * 1024 * 1024).toString('base64');
            const user = {id:'user-item', type:'userMessage', content:[{type:'image', url:img}]};
            const tool = {id:'tool-item', type:'commandExecution', aggregatedOutput:'x'.repeat(4 * 1024 * 1024)};
            const item = params.threadId === 'exceptional-tool' ? tool : user;
            const data = method === 'thread/turns/list'
              ? [{id:turnId, items:params.itemsView === 'full' ? [item] : []}]
              : [{turnId, item}];
            process.stdout.write(JSON.stringify({id, result:{data, nextCursor:null}}) + '\\n');
          });
        `,
      ],
      requestTimeoutMs: 5000,
    },
    "codex",
    [],
    () => {},
    (error) => failures.push(error),
    () => {},
  );
  try {
    for (const paginated of [true, false]) {
      const history = await codexHistoryPage(transport, "fixture", paginated);
      assert.equal(history.items.length, 1);
      const compact = JSON.stringify(history.items[0]);
      assert.match(compact, /"user-item"/);
      assert.match(compact, /"historyDigest":"[a-f0-9]{64}"/);
      assert.ok(compact.length < 256);
      await assert.rejects(
        codexHistoryPage(transport, "exceptional-tool", paginated),
        /saved Codex history item exceeds/,
      );
    }
    assert.deepEqual(failures, []);
  } finally {
    await transport.close();
  }
});

test("Claude picker names known versions and preserves native choices and custom labels", () => {
  assert.deepEqual(
    nativeModels([
      {
        value: "default",
        displayName: "Default (recommended)",
        description: "",
        resolvedModel: "claude-opus-5-5",
      },
      {
        value: "opus",
        displayName: "Opus",
        description: "",
        resolvedModel: "claude-opus-5-5",
      },
      {
        value: "fable",
        displayName: "Fable",
        description: "",
        resolvedModel: "claude-fable-5-2",
      },
      {
        value: "claude-fable-5-1",
        displayName: "Fable 5.2",
        description: "",
        resolvedModel: "claude-fable-5-1",
      },
      {
        value: "sonnet[1m]",
        displayName: "Sonnet (1M context)",
        description: "",
        resolvedModel: "claude-sonnet-4-6-20261001",
      },
      {
        value: "claude-haiku-5",
        displayName: "Claude Haiku 5 (preview)",
        description: "",
      },
      {
        value: "mythos",
        displayName: "Claude Mythos 5.2",
        description: "",
      },
      {
        value: "fable",
        displayName: "Fable",
        description: "",
        resolvedModel: "invented-fable-5-1",
      },
      { value: "opus", displayName: "Opus", description: "" },
      {
        value: "sonnet",
        displayName: "invented-gateway-model",
        description: "",
        resolvedModel: "invented-gateway-model",
      },
    ]),
    [
      {
        value: "default",
        label: "Default (recommended)",
        menuLabel: "Default (recommended) — Opus 5.5",
      },
      { value: "opus", label: "Opus 5.5" },
      { value: "fable", label: "Fable 5.2" },
      { value: "claude-fable-5-1", label: "Fable 5.1" },
      { value: "sonnet[1m]", label: "Sonnet 4.6 (1M context)" },
      { value: "claude-haiku-5", label: "Haiku 5 (preview)" },
      { value: "mythos", label: "Mythos 5.2" },
      {
        value: "fable",
        label: "Fable",
        menuLabel: "Fable (invented-fable-5-1)",
      },
      { value: "opus", label: "Opus", menuLabel: "Opus (version unavailable)" },
      {
        value: "sonnet",
        label: "invented-gateway-model",
        menuLabel: "invented-gateway-model",
      },
    ],
  );
});
