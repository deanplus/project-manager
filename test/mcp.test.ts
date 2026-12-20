import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  createMcpSession,
  DEFAULT_MCP_PROTOCOL_VERSION,
  handleMcpPayload,
  listMcpTools,
  openLedger,
  run,
  runMcpStdio,
  type StatusEntry,
  type Todo,
} from "../src/index.js";

function initRequest(id: string | number = 1, protocolVersion = "2025-11-25") {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    },
  };
}

function createReadySession(
  db: ReturnType<typeof openLedger>,
  protocolVersion = "2025-11-25",
) {
  const session = createMcpSession();
  const res = handleMcpPayload(
    db,
    initRequest(1, protocolVersion),
    session,
    "0.5.3",
  ) as { result: { protocolVersion: string } };
  assert.equal(session.stage, "initializing");
  assert.equal(
    handleMcpPayload(
      db,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      session,
      "0.5.3",
    ),
    null,
  );
  assert.equal(session.stage, "initialized");
  return { session, negotiated: res.result.protocolVersion };
}

function callMcpTool(
  db: ReturnType<typeof openLedger>,
  session: ReturnType<typeof createMcpSession>,
  name: string,
  args?: Record<string, unknown>,
  id: string | number = 10,
) {
  return handleMcpPayload(
    db,
    {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: args === undefined ? { name } : { name, arguments: args },
    },
    session,
    "0.5.3",
  ) as {
    result?: { content: { type: string; text: string }[]; isError?: boolean };
    error?: { code: number; message: string };
  };
}

test("MCP protocol lifecycle, request ID validation, batching rules, and error boundaries", () => {
  const db = openLedger(":memory:");
  try {
    const session = createMcpSession();

    // Pre-initialize: ping works, cancelled notification is silent, tools/list & batch rejected
    assert.deepEqual(
      handleMcpPayload(
        db,
        { jsonrpc: "2.0", id: "p1", method: "ping" },
        session,
      ),
      { jsonrpc: "2.0", id: "p1", result: {} },
    );
    assert.equal(
      handleMcpPayload(
        db,
        { jsonrpc: "2.0", method: "notifications/cancelled" },
        session,
      ),
      null,
    );
    assert.equal(
      (
        handleMcpPayload(
          db,
          { jsonrpc: "2.0", id: 2, method: "tools/list" },
          session,
        ) as { error: { code: number; message: string } }
      ).error.message,
      "Server not initialized",
    );
    assert.equal(
      (
        handleMcpPayload(db, [initRequest(3, "2025-03-26")], session) as {
          error: { code: number };
        }
      ).error.code,
      -32600,
    );

    // Invalid requests & IDs
    assert.equal(
      (
        handleMcpPayload(db, "not-an-object", session) as {
          error: { code: number };
        }
      ).error.code,
      -32600,
    );
    assert.equal(
      (
        handleMcpPayload(
          db,
          { jsonrpc: "2.0", id: null, method: "ping" },
          session,
        ) as { error: { code: number; message: string } }
      ).error.code,
      -32600,
    );
    assert.equal(
      (
        handleMcpPayload(
          db,
          { jsonrpc: "2.0", id: 1.5, method: "ping" },
          session,
        ) as { error: { code: number } }
      ).error.code,
      -32600,
    );
    assert.equal(
      (
        handleMcpPayload(
          db,
          { jsonrpc: "1.0", id: 4, method: "ping" },
          session,
        ) as { error: { code: number } }
      ).error.code,
      -32600,
    );
    assert.deepEqual(
      handleMcpPayload(db, { jsonrpc: "1.0", method: "ping" }, session),
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      },
    );

    // Invalid initialize params
    assert.equal(
      (
        handleMcpPayload(
          db,
          { jsonrpc: "2.0", id: 5, method: "initialize" },
          session,
        ) as { error: { code: number } }
      ).error.code,
      -32602,
    );
    assert.equal(
      (
        handleMcpPayload(
          db,
          {
            jsonrpc: "2.0",
            id: 6,
            method: "initialize",
            params: { protocolVersion: "2025-11-25", capabilities: {} },
          },
          session,
        ) as { error: { code: number } }
      ).error.code,
      -32602,
    );

    // Unknown protocolVersion negotiates to default
    const initRes = handleMcpPayload(
      db,
      initRequest(7, "2099-01-01"),
      session,
      "0.5.3",
    ) as {
      result: { protocolVersion: string; serverInfo: { version: string } };
    };
    assert.equal(initRes.result.protocolVersion, DEFAULT_MCP_PROTOCOL_VERSION);
    assert.equal(initRes.result.serverInfo.version, "0.5.3");

    // In initializing stage: duplicate initialize & tools/list rejected
    assert.equal(
      (
        handleMcpPayload(db, initRequest(8), session) as {
          error: { code: number };
        }
      ).error.code,
      -32600,
    );
    assert.match(
      (
        handleMcpPayload(
          db,
          { jsonrpc: "2.0", id: 9, method: "tools/list" },
          session,
        ) as { error: { message: string } }
      ).error.message,
      /notifications\/initialized/,
    );

    // Complete handshake
    assert.equal(
      handleMcpPayload(
        db,
        { jsonrpc: "2.0", method: "notifications/initialized", params: true },
        session,
      ),
      null,
    );
    assert.equal(session.stage, "initializing");
    assert.equal(
      handleMcpPayload(
        db,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        session,
      ),
      null,
    );
    assert.equal(session.stage, "initialized");

    // Batch rejected on 2025-06-18
    assert.equal(
      (
        handleMcpPayload(
          db,
          [{ jsonrpc: "2.0", id: 10, method: "ping" }],
          session,
        ) as { error: { code: number } }
      ).error.code,
      -32600,
    );

    // Illegal notification (tools/call without id) must NOT execute side effects
    assert.equal(
      handleMcpPayload(
        db,
        {
          jsonrpc: "2.0",
          method: "tools/call",
          params: {
            name: "set_project",
            arguments: { project: "ghost-project" },
          },
        },
        session,
      ),
      null,
    );
    const listedProjects = JSON.parse(
      callMcpTool(db, session, "list_projects").result!.content[0].text,
    ) as unknown[];
    assert.equal(listedProjects.length, 0);

    // tools/list, cursor rejection, bad params, unknown method, unknown tool
    const listRes = handleMcpPayload(
      db,
      { jsonrpc: "2.0", id: 11, method: "tools/list" },
      session,
    ) as { result: { tools: ReturnType<typeof listMcpTools> } };
    assert.equal(listRes.result.tools.length, 14);
    assert.equal(listRes.result.tools, listMcpTools());
    assert.equal(
      (
        handleMcpPayload(
          db,
          { jsonrpc: "2.0", id: 12, method: "tools/list", params: "bad" },
          session,
        ) as { error: { code: number } }
      ).error.code,
      -32602,
    );
    assert.equal(
      (
        handleMcpPayload(
          db,
          {
            jsonrpc: "2.0",
            id: 13,
            method: "tools/list",
            params: { cursor: "abc" },
          },
          session,
        ) as { error: { code: number } }
      ).error.code,
      -32602,
    );
    assert.equal(
      (
        handleMcpPayload(
          db,
          { jsonrpc: "2.0", id: 14, method: "tools/list", params: {} },
          session,
        ) as { result: { tools: unknown[] } }
      ).result.tools.length,
      14,
    );
    assert.equal(
      (
        handleMcpPayload(
          db,
          { jsonrpc: "2.0", id: 15, method: "tools/call", params: {} },
          session,
        ) as { error: { code: number } }
      ).error.code,
      -32602,
    );
    assert.equal(
      (
        handleMcpPayload(
          db,
          {
            jsonrpc: "2.0",
            id: 16,
            method: "tools/call",
            params: { name: "list_projects", arguments: "nope" },
          },
          session,
        ) as { error: { code: number } }
      ).error.code,
      -32602,
    );
    assert.equal(
      callMcpTool(db, session, "nonexistent_tool").error!.code,
      -32602,
    );
    assert.equal(
      (
        handleMcpPayload(
          db,
          { jsonrpc: "2.0", id: 17, method: "unknown/method" },
          session,
        ) as { error: { code: number } }
      ).error.code,
      -32601,
    );

    // 2025-03-26 session supports bounded batching and rejects initialize in batch
    const batchSession = createReadySession(db, "2025-03-26").session;
    const batchRes = handleMcpPayload(
      db,
      [
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { jsonrpc: "2.0", method: "notifications/cancelled" },
        initRequest(2, "2025-03-26"),
      ],
      batchSession,
    ) as { id: number; result?: unknown; error?: { code: number } }[];
    assert.equal(batchRes.length, 2);
    assert.deepEqual(batchRes[0].result, {});
    assert.equal(batchRes[1].error!.code, -32600);
    // Notification-only batch returns null
    assert.equal(
      handleMcpPayload(
        db,
        [{ jsonrpc: "2.0", method: "notifications/cancelled" }],
        batchSession,
      ),
      null,
    );
    // Empty batch rejected
    assert.equal(
      (handleMcpPayload(db, [], batchSession) as { error: { code: number } })
        .error.code,
      -32600,
    );
  } finally {
    db.close();
  }

  // Internal error boundary when DB is closed
  const closedSession = createMcpSession();
  closedSession.stage = "initialized";
  const internalErr = callMcpTool(db, closedSession, "list_projects");
  assert.equal(internalErr.error!.code, -32603);
});

test("all 14 MCP tools enforce annotations, validation, domain semantics, and retry contracts", () => {
  const db = openLedger(":memory:");
  try {
    const { session } = createReadySession(db, "2025-11-25");

    // Verify exact ToolAnnotations contract (F10)
    const byName = new Map(listMcpTools().map((t) => [t.name, t.annotations]));
    for (const ro of [
      "list_projects",
      "get_current",
      "list_open_work",
      "list_todos",
      "get_history",
      "get_status_at",
      "get_entry",
    ]) {
      assert.deepEqual(byName.get(ro), {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }
    assert.equal(byName.get("create_todo")!.destructiveHint, false);
    assert.equal(byName.get("create_todo")!.idempotentHint, false);
    assert.equal(byName.get("convert_next_step")!.destructiveHint, false);
    assert.equal(byName.get("convert_next_step")!.idempotentHint, false);
    assert.equal(byName.get("complete_entry")!.destructiveHint, false);
    assert.equal(byName.get("complete_entry")!.idempotentHint, true);
    for (const destructive of [
      "set_project",
      "update_todo",
      "add_status",
      "revoke_completion",
    ]) {
      assert.equal(byName.get(destructive)!.destructiveHint, true);
    }

    const ok = (name: string, args?: Record<string, unknown>) => {
      const res = callMcpTool(db, session, name, args);
      assert.equal(res.error, undefined);
      assert.notEqual(res.result!.isError, true, res.result!.content[0].text);
      return JSON.parse(res.result!.content[0].text) as unknown;
    };
    const fail = (name: string, args?: Record<string, unknown>) => {
      const res = callMcpTool(db, session, name, args);
      assert.equal(res.result!.isError, true);
      return res.result!.content[0].text;
    };

    // 1. set_project (create, update, null-clear)
    const proj = ok("set_project", {
      project: "alpha",
      displayName: "Alpha",
      description: "Initial desc",
      notes: "Initial note",
    }) as { project: string; description?: string; notes?: string };
    assert.equal(proj.description, "Initial desc");
    const cleared = ok("set_project", {
      project: "alpha",
      description: null,
      notes: null,
    }) as { description?: string; notes?: string };
    assert.equal(cleared.description, undefined);
    assert.equal(cleared.notes, undefined);

    // 2. add_status requires explicit valid status (never defaults to completed!)
    assert.match(
      fail("add_status", { project: "alpha", summary: "Missing status" }),
      /status is required/,
    );
    assert.match(
      fail("add_status", {
        project: "alpha",
        status: null,
        summary: "Null status",
      }),
      /status is required/,
    );
    assert.match(
      fail("add_status", {
        project: "alpha",
        status: "active",
        summary: "Mixed",
        nextSteps: ["A"],
        nextTodoUids: [],
      }),
      /cannot combine nextSteps and nextTodoUids/,
    );

    // Fresh add_status returns { entry, inserted: true } with default source = "agent"
    const firstAdd = ok("add_status", {
      project: "alpha",
      status: "active",
      summary: "Kickoff",
      progress: "Started",
      blockers: ["Wait"],
      nextSteps: ["Ship v1"],
      decisions: ["Use stdio"],
      tags: ["mcp"],
      occurredAt: "2026-08-03T10:00:00Z",
      externalRef: "ref-1",
    }) as { entry: StatusEntry; inserted: boolean };
    assert.equal(firstAdd.inserted, true);
    assert.equal(firstAdd.entry.source, "agent");
    const todoUid = firstAdd.entry.nextTodoUids![0];

    // Replay with same externalRef returns inserted: false and does NOT close new doneTodoUids
    const replayAdd = ok("add_status", {
      project: "alpha",
      status: "active",
      summary: "Kickoff",
      doneTodoUids: [todoUid],
      externalRef: "ref-1",
    }) as { entry: StatusEntry; inserted: boolean };
    assert.equal(replayAdd.inserted, false);
    assert.equal(replayAdd.entry.uid, firstAdd.entry.uid);
    const openAfterReplay = ok("list_todos", {
      project: "alpha",
      status: "open",
    }) as Todo[];
    assert.equal(openAfterReplay.length, 1);

    // 3. create_todo & update_todo
    const createdTodo = ok("create_todo", {
      title: "Standalone task",
      project: "alpha",
      entryUid: firstAdd.entry.uid,
      content: "Details",
      startAt: "2026-08-03T10:00:00Z",
      dueAt: "2026-08-04T10:00:00Z",
    }) as Todo;
    assert.equal(createdTodo.status, "open");
    const updatedTodo = ok("update_todo", {
      uid: createdTodo.uid,
      title: "Updated task",
      content: null,
      startAt: null,
      dueAt: null,
    }) as Todo;
    assert.equal(updatedTodo.title, "Updated task");
    assert.equal(updatedTodo.content, null);

    // 4. add_status closing & cancelling Todos, pinning via nextTodoUids, explicit source, completes
    const secondAdd = ok("add_status", {
      project: "alpha",
      status: "active",
      summary: "Milestone done",
      nextMode: "replace",
      nextTodoUids: [],
      doneTodoUids: [todoUid],
      cancelTodoUids: [createdTodo.uid],
      occurredAt: "2026-08-03T12:00:00Z",
      source: "human",
      completes: [firstAdd.entry.uid],
    }) as { entry: StatusEntry; inserted: boolean };
    assert.equal(secondAdd.inserted, true);
    assert.equal(secondAdd.entry.source, "human");

    // 5. complete_entry (idempotent) & revoke_completion (second call rejected)
    const comp = ok("complete_entry", {
      entry: firstAdd.entry.uid,
      by: secondAdd.entry.uid,
      reason: "verified",
      source: "human",
    }) as { action: string };
    assert.equal(comp.action, "complete");
    const rev = ok("revoke_completion", {
      entry: firstAdd.entry.uid,
      by: secondAdd.entry.uid,
      reason: "needs follow-up",
    }) as { action: string };
    assert.equal(rev.action, "revoke");
    assert.match(
      fail("revoke_completion", {
        entry: firstAdd.entry.uid,
        by: secondAdd.entry.uid,
        reason: "retry",
      }),
      /no matching active completion/,
    );
    // Re-complete without optional source/reason to cover defaults
    ok("complete_entry", {
      entry: firstAdd.entry.uid,
      by: secondAdd.entry.uid,
    });
    ok("revoke_completion", {
      entry: firstAdd.entry.uid,
      by: secondAdd.entry.uid,
      reason: "second revoke",
      source: "human",
    });

    // 6. convert_next_step on a legacy snapshot
    db.prepare(
      `INSERT INTO projects(slug, display_name, created_at) VALUES ('legacy', 'Legacy', '2026-08-03T09:00:00Z')`,
    ).run();
    const legacyPid = (
      db.prepare("SELECT id FROM projects WHERE slug = 'legacy'").get() as {
        id: number;
      }
    ).id;
    const legacyUid = "11111111-1111-4111-8111-111111111111";
    db.prepare(
      `INSERT INTO status_entries(project_id, status, summary, blockers_json, next_steps_json, decisions_json, tags_json, occurred_at, recorded_at, source, uid, next_todo_uids_json)
       VALUES (?, 'active', 'Legacy snap', '[]', '["Old step 1","Old step 2"]', '[]', '[]', '2026-08-03T09:00:00Z', '2026-08-03T09:00:00Z', 'human', ?, NULL)`,
    ).run(legacyPid, legacyUid);
    assert.match(
      fail("convert_next_step", { project: "" }),
      /project must be a non-empty string/,
    );
    assert.match(
      fail("get_current", { project: "" }),
      /project must be a non-empty string/,
    );
    assert.match(
      fail("create_todo", { title: "Invalid", project: null }),
      /project must be a string/,
    );
    assert.equal((ok("list_todos", { project: "legacy" }) as Todo[]).length, 0);
    const convertedOne = ok("convert_next_step", {
      entry: legacyUid,
      index: 0,
    }) as Todo[];
    assert.equal(convertedOne.length, 1);
    const convertedAll = ok("convert_next_step", { all: true }) as Todo[];
    assert.equal(convertedAll.length, 2);

    // 7. Read tools: list_projects, get_current, list_open_work, list_todos, get_history, get_status_at, get_entry
    assert.equal(
      (ok("list_projects", { query: "alpha" }) as unknown[]).length,
      1,
    );
    const cur = ok("get_current", { project: "alpha" }) as {
      openWork: unknown[];
    }[];
    assert.equal(cur.length, 1);
    assert.deepEqual(cur[0].openWork, []);
    assert.equal(
      (ok("list_open_work", { project: "legacy" }) as unknown[]).length,
      2,
    );
    assert.equal((ok("list_todos") as unknown[]).length, 4);
    assert.equal(
      (
        ok("get_history", {
          project: "alpha",
          since: "2026-08-03T09:00:00Z",
          until: "2026-08-03T13:00:00Z",
          limit: 10,
          offset: 0,
        }) as unknown[]
      ).length,
      2,
    );
    assert.equal((ok("get_history") as unknown[]).length, 3);
    assert.equal(
      (
        ok("get_status_at", {
          project: "alpha",
          at: "2026-08-03T11:00:00Z",
        }) as StatusEntry
      ).uid,
      firstAdd.entry.uid,
    );
    assert.equal(
      ok("get_status_at", { project: "alpha", at: "2020-01-01T00:00:00Z" }),
      null,
    );
    assert.equal(
      (ok("get_entry", { ref: String(firstAdd.entry.id) }) as StatusEntry).uid,
      firstAdd.entry.uid,
    );
    assert.equal(ok("get_entry", { ref: "missing-uid" }), null);

    // 8. Input type validation coverage
    assert.match(fail("list_projects", { extra: 1 }), /unknown argument/);
    assert.match(fail("list_projects", { query: 123 }), /must be a string/);
    assert.match(
      fail("get_entry", { ref: "   " }),
      /must be a non-empty string/,
    );
    assert.match(
      fail("list_todos", { status: "bogus" }),
      /status must be open, completed, or cancelled/,
    );
    assert.match(
      fail("get_history", { limit: -1 }),
      /must be a non-negative integer/,
    );
    assert.match(
      fail("add_status", {
        project: "alpha",
        status: "active",
        summary: "Bad array",
        tags: [123],
      }),
      /must be an array of strings/,
    );
    assert.match(
      fail("convert_next_step", { all: "yes" }),
      /must be a boolean/,
    );
  } finally {
    db.close();
  }
});

test("runMcpStdio handles framing, chunking, oversized lines, stderr diagnostics, and CLI execution", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pmgr-mcp-stdio-"));
  const dbPath = join(dir, "ledger.sqlite");
  const previous = process.env.PMGR_DB_PATH;
  try {
    // 1. Framing, chunked reads, CRLF, blank line, parse error, oversized line + recovery, trailing line
    const input = new PassThrough();
    const output = new PassThrough();
    const errOut = new PassThrough();
    const lines: string[] = [];
    let stderrText = "";
    output.on("data", (chunk: Buffer) => {
      lines.push(chunk.toString("utf8"));
    });
    errOut.on("data", (chunk: Buffer) => {
      stderrText += chunk.toString("utf8");
    });

    const db = openLedger(":memory:");
    const done = runMcpStdio({
      db,
      dbPath: ":memory:",
      input,
      output,
      errorOutput: errOut,
      maxLineBytes: 180,
      serverVersion: "0.5.3",
    });

    // Chunked initialize request with CRLF and leading blank line
    const initStr = JSON.stringify(initRequest(1, "2025-11-25"));
    input.write("\n  \r\n");
    input.write(initStr.slice(0, 20));
    input.write(initStr.slice(20) + "\r\n");
    // Notification (produces no stdout)
    input.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) +
        "\n",
    );
    // Invalid JSON -> -32700
    input.write("{bad-json\n");
    // Invalid UTF-8 in otherwise valid JSON must never create a Todo.
    const invalidFrame = Buffer.concat([
      Buffer.from(
        '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"create_todo","arguments":{"title":"',
      ),
      Buffer.from([0xff]),
      Buffer.from('"}}}\n'),
    ]);
    input.write(invalidFrame);
    assert.equal(
      db.prepare("SELECT COUNT(*) AS count FROM todos").pluck().get(),
      0,
    );
    // A valid multi-byte character split across chunks is preserved.
    const utf8Frame = Buffer.from(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "create_todo", arguments: { title: "测试" } },
      }) + "\n",
    );
    const split = utf8Frame.indexOf(Buffer.from("测试")) + 1;
    input.write(utf8Frame.subarray(0, split));
    input.write(utf8Frame.subarray(split));
    assert.equal(db.prepare("SELECT title FROM todos").pluck().get(), "测试");
    // Oversized line within single chunk -> -32600
    input.write("x".repeat(200) + "\n");
    // Oversized line split across chunks (triggers discarding across chunks)
    input.write("y".repeat(190));
    input.write("z".repeat(20));
    input.write("w\n");
    // Trailing valid request without trailing newline (processed on end)
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }));
    input.end();
    await done;
    // Second close event after settled is a no-op
    input.emit("close");
    db.close();

    assert.match(stderrText, /project-mgr MCP stdio ready/);
    const responses = lines
      .join("")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            id: unknown;
            error?: { code: number };
            result?: unknown;
          },
      );
    assert.equal(responses[0].id, 1);
    assert.equal(responses[1].error!.code, -32700);
    assert.equal(responses[2].error!.code, -32700);
    assert.equal(responses[3].id, 4);
    assert.equal(responses[4].error!.code, -32600);
    assert.equal(responses[5].error!.code, -32600);
    assert.deepEqual(responses[6], { jsonrpc: "2.0", id: 2, result: {} });

    // 2. runMcpStdio opening own DB with init: true, string-encoded stream, and error cleanup path
    const ownInput = new PassThrough();
    ownInput.setEncoding("utf8");
    const ownOutput = new PassThrough();
    const ownErr = new PassThrough();
    const ownDone = runMcpStdio({
      dbPath,
      init: true,
      input: ownInput,
      output: ownOutput,
      errorOutput: ownErr,
    });
    ownInput.write(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n",
    );
    ownInput.end();
    await ownDone;

    // Startup error closes owned DB cleanly
    const throwingErr = {
      write() {
        throw new Error("stderr broken");
      },
    } as unknown as NodeJS.WritableStream;
    assert.throws(
      () =>
        runMcpStdio({
          dbPath,
          errorOutput: throwingErr,
          input: new PassThrough(),
          output: new PassThrough(),
        }),
      /stderr broken/,
    );
    // Also cover non-owned DB error path (closeDb = false)
    const callerDb = openLedger(":memory:");
    assert.throws(
      () =>
        runMcpStdio({
          db: callerDb,
          errorOutput: throwingErr,
          input: new PassThrough(),
          output: new PassThrough(),
        }),
      /stderr broken/,
    );
    callerDb.close();

    // 3. CLI flags & help validation
    process.env.PMGR_DB_PATH = join(dir, "absent.sqlite");
    let helpOut = "";
    run(["mcp", "--help"], (chunk) => {
      helpOut += chunk;
    });
    assert.match(helpOut, /Usage: pmgr mcp/);
    assert.throws(
      () => run(["mcp", "--json"]),
      /only supported with mcp --http/,
    );
    assert.throws(() => run(["mcp"]), /Ledger database not found/);

    // 4. Real child-process CLI stdio test (`pmgr mcp --stdio --init`)
    const cliDb = join(dir, "cli-mcp.sqlite");
    const stdinPayload =
      [
        JSON.stringify(initRequest(1, "2025-11-25")),
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "add_status",
            arguments: {
              project: "demo",
              status: "active",
              summary: "From stdio MCP",
              nextSteps: ["Verify Gemini App"],
            },
          },
        }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "list_open_work", arguments: { project: "demo" } },
        }),
      ].join("\n") + "\n";

    const child = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/cli.ts", "mcp", "--stdio", "--init"],
      {
        encoding: "utf8",
        input: stdinPayload,
        env: { ...process.env, PMGR_DB_PATH: cliDb },
      },
    );
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stderr, /project-mgr MCP stdio ready/);
    const cliResponses = child.stdout
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            id: number;
            result: { content?: { text: string }[] };
          },
      );
    assert.equal(cliResponses.length, 3);
    const openWorkResult = JSON.parse(
      cliResponses[2].result.content![0].text,
    ) as { title: string }[];
    assert.equal(openWorkResult.length, 1);
    assert.equal(openWorkResult[0].title, "Verify Gemini App");
  } finally {
    if (previous === undefined) delete process.env.PMGR_DB_PATH;
    else process.env.PMGR_DB_PATH = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stdio MCP exits on SIGTERM even when the client keeps stdin open", async () => {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", "mcp"],
    {
      env: { ...process.env, PMGR_DB_PATH: ":memory:" },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
  try {
    // Wait for a protocol response so the signal handlers are installed.
    child.stdout.once("data", () => child.kill("SIGTERM"));
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n",
    );
    const result = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    assert.deepEqual(result, { code: 0, signal: null });
  } finally {
    clearTimeout(timeout);
    child.stdin.destroy();
    child.kill();
  }
});
