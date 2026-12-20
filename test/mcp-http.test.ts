import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer as createRawHttpServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { run } from "../src/cli.js";
import { addStatus, listTodos, openLedger } from "../src/db.js";
import { ValidationError } from "../src/domain.js";
import {
  isLoopbackHost,
  runMcpRemote,
  startMcpHttpServer,
  validateMcpToken,
} from "../src/mcp.js";

const VALID_TOKEN = "a".repeat(32);

function makeTempDb(seed = true): { dir: string; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "pmgr-mcp-http-"));
  const dbPath = join(dir, "ledger.sqlite");
  if (seed) {
    const db = openLedger(dbPath);
    addStatus(db, {
      project: "alpha",
      status: "active",
      summary: "Initial HTTP MCP seed",
      nextSteps: ["Verify LAN MCP"],
    });
    db.close();
  }
  return { dir, dbPath };
}

function rawHttpExchange(
  port: number,
  rawRequest: string,
): Promise<{ status: number; headers: string; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(rawRequest);
    });
    const chunks: Buffer[] = [];
    socket.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    socket.on("error", reject);
    socket.on("end", () => {
      const full = Buffer.concat(chunks).toString("utf8");
      const splitIndex = full.indexOf("\r\n\r\n");
      const head = splitIndex >= 0 ? full.slice(0, splitIndex) : full;
      const body = splitIndex >= 0 ? full.slice(splitIndex + 4) : "";
      const statusMatch = /^HTTP\/1\.1 (\d+)/.exec(head);
      resolve({
        status: statusMatch ? Number(statusMatch[1]) : 0,
        headers: head,
        body,
      });
    });
  });
}

function makeInitPayload(id: string | number = 1, version = "2025-06-18") {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: version,
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    },
  };
}

test("token, loopback, and CLI flag validation for pmgr mcp modes", async () => {
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("LOCALHOST"), true);
  assert.equal(isLoopbackHost("0.0.0.0"), false);
  assert.equal(isLoopbackHost("192.168.31.10"), false);

  assert.equal(validateMcpToken("short-ok", false), "short-ok");
  assert.equal(validateMcpToken(VALID_TOKEN, true), VALID_TOKEN);
  assert.throws(() => validateMcpToken("", false), /printable non-whitespace/);
  assert.throws(() => validateMcpToken("has space", false), /printable/);
  assert.throws(() => validateMcpToken("has\nnewline", false), /printable/);
  assert.throws(() => validateMcpToken("too-short", true), /at least 32/);

  for (const args of [
    ["mcp", "--stdio", "--http"],
    ["mcp", "--http", "--remote", "http://127.0.0.1:3100/mcp"],
    ["mcp", "--stdio", "--remote", "http://127.0.0.1:3100/mcp"],
    ["mcp", "--remote", "http://127.0.0.1:3100/mcp", "--init"],
    ["mcp", "--stdio", "--host", "127.0.0.1"],
    ["mcp", "--stdio", "--port", "3100"],
    ["mcp", "--stdio", "--json"],
    ["mcp", "--remote", "http://127.0.0.1:3100/mcp", "--json"],
  ]) {
    assert.throws(() => run(args), /mcp|--host|--remote/);
  }

  // CLI mcp --http text and --json startup output + close
  const { dir, dbPath } = makeTempDb(true);
  const prevDb = process.env.PMGR_DB_PATH;
  const prevToken = process.env.PMGR_MCP_TOKEN;
  const prevHost = process.env.PMGR_MCP_HOST;
  const prevPort = process.env.PMGR_MCP_PORT;
  delete process.env.PMGR_MCP_TOKEN;
  delete process.env.PMGR_MCP_HOST;
  delete process.env.PMGR_MCP_PORT;
  process.env.PMGR_DB_PATH = dbPath;
  try {
    let textOut = "";
    const textInst = (await run(
      ["mcp", "--http", "--host", "127.0.0.1", "--port", "0"],
      (s) => {
        textOut += s;
      },
    )) as Awaited<ReturnType<typeof startMcpHttpServer>>;
    assert.match(
      textOut,
      /MCP HTTP server running at http:\/\/127\.0\.0\.1:\d+\/mcp \(auth: disabled\)/,
    );
    await textInst.close();

    process.env.PMGR_MCP_TOKEN = VALID_TOKEN;
    process.env.PMGR_MCP_PORT = "0";
    let authTextOut = "";
    const authTextInst = (await run(["mcp", "--http"], (s) => {
      authTextOut += s;
    })) as Awaited<ReturnType<typeof startMcpHttpServer>>;
    assert.match(authTextOut, /\(auth: enabled\)/);
    await authTextInst.close();

    let jsonOut = "";
    const jsonInst = (await run(
      ["mcp", "--http", "--port", "0", "--json"],
      (s) => {
        jsonOut += s;
      },
    )) as Awaited<ReturnType<typeof startMcpHttpServer>>;
    const parsed = JSON.parse(jsonOut) as {
      url: string;
      healthUrl: string;
      authRequired: boolean;
    };
    assert.equal(parsed.authRequired, true);
    assert.match(parsed.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    assert.match(parsed.healthUrl, /^http:\/\/127\.0\.0\.1:\d+\/health$/);
    await jsonInst.close();

    // CLI mcp --remote rejects bad URL before touching any DB
    process.env.PMGR_DB_PATH = join(dir, "missing", "never-opened.sqlite");
    await assert.rejects(
      () =>
        run(["mcp", "--remote", "ftp://127.0.0.1:3100/mcp"]) as Promise<void>,
      /http:\/\/ or https:\/\//,
    );
  } finally {
    if (prevDb === undefined) delete process.env.PMGR_DB_PATH;
    else process.env.PMGR_DB_PATH = prevDb;
    if (prevToken === undefined) delete process.env.PMGR_MCP_TOKEN;
    else process.env.PMGR_MCP_TOKEN = prevToken;
    if (prevHost === undefined) delete process.env.PMGR_MCP_HOST;
    else process.env.PMGR_MCP_HOST = prevHost;
    if (prevPort === undefined) delete process.env.PMGR_MCP_PORT;
    else process.env.PMGR_MCP_PORT = prevPort;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("startMcpHttpServer startup guards, env config, ownership, IPv6, and EADDRINUSE", async () => {
  const { dir, dbPath } = makeTempDb(true);
  const missingPath = join(dir, "missing.sqlite");
  const initPath = join(dir, "inited.sqlite");
  const prevHost = process.env.PMGR_MCP_HOST;
  const prevPort = process.env.PMGR_MCP_PORT;
  const prevToken = process.env.PMGR_MCP_TOKEN;
  delete process.env.PMGR_MCP_HOST;
  delete process.env.PMGR_MCP_PORT;
  delete process.env.PMGR_MCP_TOKEN;

  try {
    await assert.rejects(
      () => startMcpHttpServer({ host: "   ", port: 0, dbPath }),
      /host must be non-empty/,
    );
    await assert.rejects(
      () => startMcpHttpServer({ host: "127.0.0.1", port: -1, dbPath }),
      /between 0 and 65535/,
    );
    await assert.rejects(
      () => startMcpHttpServer({ host: "127.0.0.1", port: 70000, dbPath }),
      /between 0 and 65535/,
    );
    await assert.rejects(
      () => startMcpHttpServer({ host: "0.0.0.0", dbPath }),
      /PMGR_MCP_TOKEN/,
    );
    await assert.rejects(
      () =>
        startMcpHttpServer({
          host: "0.0.0.0",
          port: 0,
          dbPath,
          token: "short",
        }),
      /at least 32/,
    );
    await assert.rejects(
      () =>
        startMcpHttpServer({
          host: "0.0.0.0",
          port: 0,
          dbPath: ":memory:",
          token: VALID_TOKEN,
        }),
      /:memory: is not allowed/,
    );
    await assert.rejects(
      () =>
        startMcpHttpServer({ host: "127.0.0.1", port: 0, dbPath: missingPath }),
      /not found/,
    );

    // --init creates DB cleanly
    const inited = await startMcpHttpServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: initPath,
      init: true,
    });
    await inited.close();
    // Idempotent close
    await inited.close();

    // Env port/host + caller-supplied DB ownership
    const callerDb = openLedger(dbPath);
    process.env.PMGR_MCP_HOST = "127.0.0.1";
    process.env.PMGR_MCP_PORT = "0";
    const envServer = await startMcpHttpServer({ db: callerDb });
    await envServer.close();
    assert.equal(callerDb.open, true);

    const closeOnExitServer = await startMcpHttpServer({
      db: callerDb,
      port: 0,
      closeDbOnExit: true,
    });
    await closeOnExitServer.close();
    assert.equal(callerDb.open, false);

    // EADDRINUSE cleans up owned DB cleanly
    const occupied = await startMcpHttpServer({
      host: "127.0.0.1",
      port: 0,
      dbPath,
    });
    await assert.rejects(
      () =>
        startMcpHttpServer({
          host: "127.0.0.1",
          port: occupied.port,
          dbPath,
        }),
      /EADDRINUSE/,
    );
    await occupied.close();

    // IPv6 loopback URL formatting
    const ipv6 = await startMcpHttpServer({
      host: "::1",
      port: 0,
      dbPath,
    });
    assert.match(ipv6.url, /^http:\/\/\[::1\]:\d+\/mcp$/);
    await ipv6.close();
  } finally {
    if (prevHost === undefined) delete process.env.PMGR_MCP_HOST;
    else process.env.PMGR_MCP_HOST = prevHost;
    if (prevPort === undefined) delete process.env.PMGR_MCP_PORT;
    else process.env.PMGR_MCP_PORT = prevPort;
    if (prevToken === undefined) delete process.env.PMGR_MCP_TOKEN;
    else process.env.PMGR_MCP_TOKEN = prevToken;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP MCP security, duplicate headers, /health, framing, sessions, concurrency, and bounded close", async () => {
  const { dir, dbPath } = makeTempDb(true);
  const sharedDb = openLedger(dbPath);
  const server = await startMcpHttpServer({
    db: sharedDb,
    host: "127.0.0.1",
    port: 0,
    maxBodyBytes: 512,
    maxSessions: 2,
    sessionTtlMs: 5_000,
    shutdownGraceMs: 40,
  });

  try {
    // /health GET, HEAD, invalid method
    const hGet = await fetch(server.healthUrl);
    assert.equal(hGet.status, 200);
    assert.deepEqual(await hGet.json(), { ok: true });
    const hHead = await fetch(server.healthUrl, { method: "HEAD" });
    assert.equal(hHead.status, 200);
    assert.equal(await hHead.text(), "");
    const hPost = await fetch(server.healthUrl, { method: "POST" });
    assert.equal(hPost.status, 405);
    assert.equal(hPost.headers.get("allow"), "GET, HEAD");

    // Unknown path
    const notFound = await fetch(`http://127.0.0.1:${server.port}/unknown`);
    assert.equal(notFound.status, 404);

    // Loopback no-auth Host check + Origin check + duplicate critical headers via raw TCP
    const badHost = await rawHttpExchange(
      server.port,
      "POST /mcp HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{}",
    );
    assert.equal(badHost.status, 403);

    const dupHost = await rawHttpExchange(
      server.port,
      "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    );
    assert.equal(dupHost.status, 403);

    const dupOrigin = await rawHttpExchange(
      server.port,
      "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: http://a\r\nOrigin: http://b\r\nConnection: close\r\n\r\n",
    );
    assert.equal(dupOrigin.status, 403);

    const dupAuth = await rawHttpExchange(
      server.port,
      "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer a\r\nAuthorization: Bearer b\r\nConnection: close\r\n\r\n",
    );
    assert.equal(dupAuth.status, 401);
    assert.match(dupAuth.headers, /WWW-Authenticate: Bearer/i);

    const dupSession = await rawHttpExchange(
      server.port,
      "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nMcp-Session-Id: s1\r\nMcp-Session-Id: s2\r\nConnection: close\r\n\r\n",
    );
    assert.equal(dupSession.status, 400);

    const withOrigin = await fetch(server.url, {
      method: "POST",
      headers: {
        Origin: "http://evil.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(makeInitPayload()),
    });
    assert.equal(withOrigin.status, 403);

    // GET /mcp -> 405
    const getMcp = await fetch(server.url, { method: "GET" });
    assert.equal(getMcp.status, 405);
    assert.equal(getMcp.headers.get("allow"), "POST, DELETE");

    // Content-Type, Accept, Content-Length, streaming body cap, invalid UTF-8/JSON, mid-body abort
    const noCt = await rawHttpExchange(
      server.port,
      "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
    );
    assert.equal(noCt.status, 415);

    const badCt = await fetch(server.url, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "{}",
    });
    assert.equal(badCt.status, 415);

    const badAccept1 = await fetch(server.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/html" },
      body: "{}",
    });
    assert.equal(badAccept1.status, 406);

    const badAccept2 = await fetch(server.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json;q=0, application/*;q=bad",
      },
      body: "{}",
    });
    assert.equal(badAccept2.status, 406);

    const badCl = await rawHttpExchange(
      server.port,
      "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 999\r\nConnection: close\r\n\r\n{}",
    );
    assert.equal(badCl.status, 413);

    const nonNumericCl = await rawHttpExchange(
      server.port,
      "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: abc\r\nConnection: close\r\n\r\n",
    );
    assert.equal(nonNumericCl.status, 400);

    // Chunked streaming body exceeding maxBodyBytes (512)
    const bigChunk = "x".repeat(600);
    const streamTooBig = await rawHttpExchange(
      server.port,
      `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n${bigChunk.length.toString(16)}\r\n${bigChunk}\r\n0\r\n\r\n`,
    );
    assert.equal(streamTooBig.status, 413);

    // Client aborts mid-body
    await new Promise<void>((resolve) => {
      const sock = connect(server.port, "127.0.0.1", () => {
        sock.write(
          "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\npartial",
        );
        setTimeout(() => {
          sock.destroy();
          resolve();
        }, 15);
      });
    });

    // Invalid UTF-8 & invalid JSON -> 400 -32700
    const badUtf8 = await fetch(server.url, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: new Uint8Array([0xff, 0xfe]),
    });
    assert.equal(badUtf8.status, 400);
    assert.equal(
      ((await badUtf8.json()) as { error: { code: number } }).error.code,
      -32700,
    );

    // Initialize edge cases: 2024-11-05 rejected in header & negotiated to 2025-06-18
    const badProtoHeader = await fetch(server.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "2024-11-05",
      },
      body: JSON.stringify(makeInitPayload(1, "2025-06-18")),
    });
    assert.equal(badProtoHeader.status, 400);

    for (const sid of ["should-not-exist", ""]) {
      const initWithSid = await fetch(server.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Mcp-Session-Id": sid,
        },
        body: JSON.stringify(makeInitPayload(1, "2025-06-18")),
      });
      assert.equal(initWithSid.status, 400);
    }

    const badInitParams = await fetch(server.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {},
      }),
    });
    assert.equal(badInitParams.status, 400);

    // Non-initialize without session -> 400; unknown session -> 404
    const noSid = await fetch(server.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    });
    assert.equal(noSid.status, 400);

    const unknownSid = await fetch(server.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Mcp-Session-Id": "missing-id",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    });
    assert.equal(unknownSid.status, 404);

    // Initialize with 2024-11-05 negotiates to 2025-06-18
    const initOld = await fetch(server.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "*/*;q=0.5",
      },
      body: JSON.stringify(makeInitPayload(1, "2024-11-05")),
    });
    assert.equal(initOld.status, 200);
    const sid1 = initOld.headers.get("mcp-session-id")!;
    assert.ok(sid1);
    assert.equal(initOld.headers.get("mcp-protocol-version"), "2025-06-18");

    // Mismatched MCP-Protocol-Version on existing session -> 400
    const mismatchVer = await fetch(server.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Mcp-Session-Id": sid1,
        "MCP-Protocol-Version": "2025-03-26",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    });
    assert.equal(mismatchVer.status, 400);

    // notifications/initialized -> 202 empty body
    const notif = await fetch(server.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Mcp-Session-Id": sid1,
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    });
    assert.equal(notif.status, 202);
    assert.equal(await notif.text(), "");

    // Second session (2025-03-26) + concurrent writes from both sessions
    const init2 = await fetch(server.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(makeInitPayload(10, "2025-03-26")),
    });
    const sid2 = init2.headers.get("mcp-session-id")!;
    assert.equal(init2.headers.get("mcp-protocol-version"), "2025-03-26");
    await fetch(server.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Mcp-Session-Id": sid2,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    });

    const [w1, w2] = await Promise.all([
      fetch(server.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Mcp-Session-Id": sid1,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 21,
          method: "tools/call",
          params: {
            name: "create_todo",
            arguments: { project: "alpha", title: "Session 1 task" },
          },
        }),
      }),
      fetch(server.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Mcp-Session-Id": sid2,
        },
        body: JSON.stringify([
          {
            jsonrpc: "2.0",
            id: 22,
            method: "tools/call",
            params: {
              name: "create_todo",
              arguments: { project: "alpha", title: "Session 2 task" },
            },
          },
        ]),
      }),
    ]);
    assert.equal(w1.status, 200);
    assert.equal(w2.status, 200);

    // LRU eviction (maxSessions = 2): 3rd session evicts oldest (sid1 or sid2)
    await new Promise((r) => setTimeout(r, 5));
    await fetch(server.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Mcp-Session-Id": sid2 },
      body: JSON.stringify({ jsonrpc: "2.0", id: 23, method: "ping" }),
    });
    const init3 = await fetch(server.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(makeInitPayload(30, "2025-06-18")),
    });
    const sid3 = init3.headers.get("mcp-session-id")!;
    const evicted = await fetch(server.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Mcp-Session-Id": sid1 },
      body: JSON.stringify({ jsonrpc: "2.0", id: 24, method: "ping" }),
    });
    assert.equal(evicted.status, 404);

    // DELETE /mcp validation & cleanup
    assert.equal((await fetch(server.url, { method: "DELETE" })).status, 400);
    assert.equal(
      (
        await fetch(server.url, {
          method: "DELETE",
          headers: { "Mcp-Session-Id": "nope" },
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await fetch(server.url, {
          method: "DELETE",
          headers: {
            "Mcp-Session-Id": sid3,
            "MCP-Protocol-Version": "2025-03-26",
          },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await fetch(server.url, {
          method: "DELETE",
          headers: {
            "Mcp-Session-Id": sid3,
            "MCP-Protocol-Version": "2025-06-18",
          },
        })
      ).status,
      204,
    );
    assert.equal(
      (
        await fetch(server.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Mcp-Session-Id": sid3,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 31, method: "ping" }),
        })
      ).status,
      404,
    );

    // TTL expiry in an isolated short-TTL server (zero timing flake)
    const ttlServer = await startMcpHttpServer({
      db: sharedDb,
      host: "127.0.0.1",
      port: 0,
      sessionTtlMs: 30,
    });
    try {
      const ttlInit = await fetch(ttlServer.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(makeInitPayload(32, "2025-06-18")),
      });
      const ttlSid = ttlInit.headers.get("mcp-session-id")!;
      await new Promise((r) => setTimeout(r, 60));
      const expired = await fetch(ttlServer.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Mcp-Session-Id": ttlSid,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 33, method: "ping" }),
      });
      assert.equal(expired.status, 404);
    } finally {
      await ttlServer.close();
    }

    // Closed DB makes /health return 503 for GET and HEAD
    sharedDb.close();
    const h503 = await fetch(server.healthUrl);
    assert.equal(h503.status, 503);
    assert.deepEqual(await h503.json(), { ok: false });
    const h503Head = await fetch(server.healthUrl, { method: "HEAD" });
    assert.equal(h503Head.status, 503);

    // Bounded close with an open in-flight request triggers graceTimer closeAllConnections
    const hanging = connect(server.port, "127.0.0.1");
    await new Promise<void>((r) => hanging.once("connect", r));
    hanging.write(
      "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\npartial",
    );
    await new Promise((r) => setTimeout(r, 15));
    await server.close();
    hanging.destroy();
  } finally {
    await server.close();
    if (sharedDb.open) sharedDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP MCP Bearer auth enforcement", async () => {
  const { dir, dbPath } = makeTempDb(true);
  const server = await startMcpHttpServer({
    dbPath,
    host: "127.0.0.1",
    port: 0,
    token: VALID_TOKEN,
  });
  try {
    const noAuth = await fetch(server.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(makeInitPayload()),
    });
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.headers.get("www-authenticate"), "Bearer");

    const badScheme = await fetch(server.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Basic ${VALID_TOKEN}`,
      },
      body: JSON.stringify(makeInitPayload()),
    });
    assert.equal(badScheme.status, 401);

    const wrongToken = await fetch(server.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${"b".repeat(32)}`,
      },
      body: JSON.stringify(makeInitPayload()),
    });
    assert.equal(wrongToken.status, 401);

    const ok = await fetch(server.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${VALID_TOKEN}`,
      },
      body: JSON.stringify(makeInitPayload()),
    });
    assert.equal(ok.status, 200);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runMcpRemote end-to-end, F25/F26 batching, EOF drain, chunk backpressure, and 404 restart recovery", async () => {
  const { dir, dbPath } = makeTempDb(true);
  let server = await startMcpHttpServer({
    dbPath,
    host: "127.0.0.1",
    port: 0,
    token: VALID_TOKEN,
  });

  // Validation errors on runMcpRemote
  const prevMaxResp = process.env.PMGR_MCP_MAX_RESPONSE_BYTES;
  try {
    await assert.rejects(
      () => runMcpRemote({ url: "not-a-url" }),
      /valid http\(s\) URL/,
    );
    await assert.rejects(
      () => runMcpRemote({ url: "http://user:pass@127.0.0.1:3100/mcp" }),
      /embedded credentials/,
    );
    await assert.rejects(
      () => runMcpRemote({ url: server.url, maxResponseBytes: 0 }),
      /positive integer/,
    );
    process.env.PMGR_MCP_MAX_RESPONSE_BYTES = "not-a-number";
    await assert.rejects(
      () => runMcpRemote({ url: server.url }),
      /PMGR_MCP_MAX_RESPONSE_BYTES/,
    );
    process.env.PMGR_MCP_MAX_RESPONSE_BYTES = "999999999999999999999999";
    await assert.rejects(
      () => runMcpRemote({ url: server.url }),
      /PMGR_MCP_MAX_RESPONSE_BYTES/,
    );
    process.env.PMGR_MCP_MAX_RESPONSE_BYTES = "1048576";

    // End-to-end with Bearer token + EOF drains queued lines before DELETE
    {
      const input = new PassThrough();
      const outChunks: string[] = [];
      const errChunks: string[] = [];
      const output = new Writable({
        highWaterMark: 16,
        write(chunk, _enc, cb) {
          outChunks.push(chunk.toString("utf8"));
          setImmediate(cb);
        },
      });
      const errorOutput = new PassThrough();
      errorOutput.on("data", (c) => errChunks.push(c.toString("utf8")));

      const done = runMcpRemote({
        url: server.url,
        token: VALID_TOKEN,
        input,
        output,
        errorOutput,
        maxLineBytes: 256,
      });

      // Write initialize, initialized, tools/call, oversized line, bad UTF-8, blank, CRLF, trailing line, then EOF immediately
      input.write(`${JSON.stringify(makeInitPayload(1, "2025-06-18"))}\r\n\n`);
      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
      );
      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_current", arguments: { project: "alpha" } } })}\n`,
      );
      input.write(`${"x".repeat(300)}\n`);
      input.write(Buffer.from([0xff, 0xfe, 0x0a]));
      input.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }));
      input.end();
      await done;

      const lines = outChunks
        .join("")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      assert.equal(lines.length, 5);
      assert.equal(lines[0].id, 1);
      assert.equal(lines[1].id, 2);
      assert.equal((lines[2].error as { code: number }).code, -32600);
      assert.equal((lines[3].error as { code: number }).code, -32700);
      assert.equal(lines[4].id, 3);
      assert.match(errChunks.join(""), /auth: enabled/);
      assert.doesNotMatch(errChunks.join(""), new RegExp(VALID_TOKEN));
    }

    // F25 + F26: 2025-03-26 batch containing notifications/initialized + mixed valid/invalid/empty batch + server restart 404 recovery
    {
      const input = new PassThrough();
      const output = new PassThrough();
      const responses: unknown[] = [];
      let waitResolve: (() => void) | null = null;
      output.on("data", (chunk) => {
        for (const line of chunk.toString("utf8").split("\n")) {
          if (!line.trim()) continue;
          responses.push(JSON.parse(line));
          waitResolve?.();
        }
      });
      const waitForCount = async (n: number) => {
        while (responses.length < n) {
          await new Promise<void>((r) => {
            waitResolve = r;
          });
        }
      };

      const done = runMcpRemote({
        url: server.url,
        token: VALID_TOKEN,
        input,
        output,
        errorOutput: new PassThrough(),
      });

      input.write(`${JSON.stringify(makeInitPayload(1, "2025-03-26"))}\n`);
      await waitForCount(1);

      // F26: batch with notifications/initialized + tools/list
      input.write(
        `${JSON.stringify([
          { jsonrpc: "2.0", method: "notifications/initialized" },
          { jsonrpc: "2.0", id: 2, method: "tools/list" },
        ])}\n`,
      );
      await waitForCount(2);
      assert.ok(Array.isArray(responses[1]));
      assert.equal((responses[1] as Array<{ id: number }>)[0].id, 2);

      // F25: empty batch [], notification-only batch, mixed valid + notification + invalid element batch, invalid single
      input.write("[]\n");
      await waitForCount(3);
      assert.equal(
        (responses[2] as { error: { code: number } }).error.code,
        -32600,
      );

      input.write(
        `${JSON.stringify([{ jsonrpc: "2.0", method: "notifications/cancelled" }])}\n`,
      );
      input.write(
        `${JSON.stringify([
          { jsonrpc: "2.0", id: 3, method: "ping" },
          { jsonrpc: "2.0", method: "notifications/cancelled" },
          42,
          { jsonrpc: "2.0", id: null, method: "ping" },
          { jsonrpc: "2.0" },
        ])}\n`,
      );
      await waitForCount(4);
      const mixed = responses[3] as Array<{
        id: number | null;
        error?: { code: number };
      }>;
      assert.equal(mixed.length, 4);
      assert.equal(mixed[0].id, 3);
      assert.equal(mixed[1].id, null);

      input.write("123\n");
      await waitForCount(5);
      assert.equal((responses[4] as { id: null }).id, null);

      // Restart HTTP server on same port -> triggers single transparent 404 re-init (replaying notifications/initialized thanks to F26!)
      const port = server.port;
      await server.close();
      server = await startMcpHttpServer({
        dbPath,
        host: "127.0.0.1",
        port,
        token: VALID_TOKEN,
      });

      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" })}\n`,
      );
      await waitForCount(6);
      assert.equal(
        (responses[5] as { id: number; result: { tools: unknown[] } }).id,
        4,
      );
      assert.equal(
        (responses[5] as { result: { tools: unknown[] } }).result.tools.length,
        14,
      );

      input.end();
      await done;
    }

    // F18: chunk-level backpressure (40 lines in ONE single chunk with maxQueuedLines = 4)
    {
      const input = new PassThrough();
      const output = new PassThrough();
      let maxDepth = 0;
      const got: number[] = [];
      output.on("data", (chunk) => {
        for (const line of chunk.toString("utf8").split("\n")) {
          if (!line.trim()) continue;
          got.push((JSON.parse(line) as { id: number }).id);
        }
      });

      const done = runMcpRemote({
        url: server.url,
        token: VALID_TOKEN,
        input,
        output,
        errorOutput: new PassThrough(),
        maxQueuedLines: 4,
        onQueueDepth: (d) => {
          if (d > maxDepth) maxDepth = d;
        },
      });

      const batch40 =
        [
          JSON.stringify(makeInitPayload(1, "2025-06-18")),
          JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/initialized",
          }),
          ...Array.from({ length: 38 }, (_, i) =>
            JSON.stringify({ jsonrpc: "2.0", id: i + 2, method: "ping" }),
          ),
        ].join("\n") + "\n";

      input.write(Buffer.from(batch40, "utf8"));
      input.end();
      await done;

      assert.ok(maxDepth <= 4, `expected queue depth <= 4, got ${maxDepth}`);
      assert.equal(got.length, 39);
      assert.equal(got[0], 1);
      assert.equal(got[38], 39);
    }
  } finally {
    if (prevMaxResp === undefined)
      delete process.env.PMGR_MCP_MAX_RESPONSE_BYTES;
    else process.env.PMGR_MCP_MAX_RESPONSE_BYTES = prevMaxResp;
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runMcpRemote fault injection: P1-16 init failure, F06-F09, F19-F20, P1-17 abnormal close", async () => {
  const jsonRes = (
    body: unknown,
    status = 200,
    headers: Record<string, string> = {},
  ) =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", ...headers },
    });

  // Helper to run a scripted bridge exchange
  const runScript = async (
    lines: string[],
    fetchImpl: typeof fetch,
    extra: Partial<Parameters<typeof runMcpRemote>[0]> = {},
  ) => {
    const input = new PassThrough();
    const out: unknown[] = [];
    const errChunks: string[] = [];
    const output = new PassThrough();
    output.on("data", (c) => {
      for (const l of c.toString("utf8").split("\n")) {
        if (l.trim()) out.push(JSON.parse(l));
      }
    });
    const errorOutput = new PassThrough();
    errorOutput.on("data", (c) => errChunks.push(c.toString("utf8")));
    const done = runMcpRemote({
      url: "http://127.0.0.1:3100/mcp",
      fetchImpl,
      input,
      output,
      errorOutput,
      ...extra,
    });
    for (const l of lines) input.write(`${l}\n`);
    input.end();
    await done;
    return { out, err: errChunks.join("") };
  };

  // 1. P1-16: initial notifications/initialized fails (HTTP 500) -> DELETE half-init session -> next tools/list recovers cleanly
  {
    const calls: string[] = [];
    let sidCounter = 0;
    let failFirstNotif = true;
    const { out } = await runScript(
      [
        JSON.stringify(makeInitPayload(1, "2025-06-18")),
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      ],
      async (_u, init) => {
        const method = init?.method ?? "POST";
        const headers = init?.headers as Record<string, string>;
        if (method === "DELETE") {
          calls.push(`DELETE:${headers["Mcp-Session-Id"]}`);
          return new Response(null, { status: 204 });
        }
        const body = JSON.parse(String(init?.body)) as {
          method: string;
          id?: number;
        };
        calls.push(`${body.method}:${headers["Mcp-Session-Id"] ?? "none"}`);
        if (body.method === "initialize") {
          sidCounter += 1;
          return jsonRes(
            {
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                serverInfo: { name: "x", version: "1" },
              },
            },
            200,
            { "Mcp-Session-Id": `s${sidCounter}` },
          );
        }
        if (body.method === "notifications/initialized") {
          if (failFirstNotif) {
            failFirstNotif = false;
            return jsonRes({ error: "boom" }, 500);
          }
          return new Response(null, { status: 202 });
        }
        return jsonRes({ jsonrpc: "2.0", id: body.id, result: { tools: [] } });
      },
    );
    assert.deepEqual(calls, [
      "initialize:none",
      "notifications/initialized:s1",
      "DELETE:s1",
      "initialize:none",
      "notifications/initialized:s2",
      "tools/list:s2",
      "DELETE:s2",
    ]);
    assert.equal(
      (out[1] as { id: number; result: { tools: unknown[] } }).id,
      2,
    );
  }

  // 2. F07: re-init failures (version drift, mid-recovery notif non-202, double 404, notifications/initialized hitting 404, re-init network throw)
  {
    let step = 0;
    const { out, err } = await runScript(
      [
        JSON.stringify(makeInitPayload(1, "2025-06-18")),
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
        JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" }),
        JSON.stringify({ jsonrpc: "2.0", id: 5, method: "ping" }),
      ],
      async (_u, init) => {
        if (init?.method === "DELETE")
          return new Response(null, { status: 204 });
        step += 1;
        if (step === 1) {
          return jsonRes(
            {
              jsonrpc: "2.0",
              id: 1,
              result: { protocolVersion: "2025-06-18" },
            },
            200,
            { "Mcp-Session-Id": "s1" },
          );
        }
        if (step === 2) return new Response(null, { status: 404 }); // notif hits 404 -> reinit succeeds!
        if (step === 3) {
          return jsonRes(
            {
              jsonrpc: "2.0",
              id: 1,
              result: { protocolVersion: "2025-06-18" },
            },
            200,
            { "Mcp-Session-Id": "s2" },
          );
        }
        if (step === 4) return new Response(null, { status: 202 });
        // id 2 -> 404 -> reinit returns drifted version -> fails
        if (step === 5) return new Response(null, { status: 404 });
        if (step === 6) {
          return jsonRes(
            {
              jsonrpc: "2.0",
              id: 1,
              result: { protocolVersion: "2025-03-26" },
            },
            200,
            { "Mcp-Session-Id": "s3" },
          );
        }
        // id 3 (sessionId is null) -> reinit init ok, notif fails 500
        if (step === 7) {
          return jsonRes(
            {
              jsonrpc: "2.0",
              id: 1,
              result: { protocolVersion: "2025-06-18" },
            },
            200,
            { "Mcp-Session-Id": "s4" },
          );
        }
        if (step === 8) return new Response(null, { status: 500 });
        // id 4 -> reinit throws network error
        if (step === 9) {
          throw new TypeError("network down", {
            cause: Object.assign(new Error("connect failed"), {
              code: "ECONNREFUSED",
              syscall: "connect",
            }),
          });
        }
        // id 5 -> reinit succeeds, then request hits double 404
        if (step === 10) {
          return jsonRes(
            {
              jsonrpc: "2.0",
              id: 1,
              result: { protocolVersion: "2025-06-18" },
            },
            200,
            { "Mcp-Session-Id": "s5" },
          );
        }
        if (step === 11) return new Response(null, { status: 202 });
        if (step === 12) return new Response(null, { status: 404 });
        if (step === 13) {
          return jsonRes(
            {
              jsonrpc: "2.0",
              id: 1,
              result: { protocolVersion: "2025-06-18" },
            },
            200,
            { "Mcp-Session-Id": "s6" },
          );
        }
        if (step === 14) return new Response(null, { status: 202 });
        return new Response(null, { status: 404 });
      },
    );
    assert.equal((out[1] as { id: number; error: { code: number } }).id, 2);
    assert.equal((out[2] as { id: number; error: { code: number } }).id, 3);
    assert.equal((out[3] as { id: number; error: { code: number } }).id, 4);
    assert.match(
      err,
      /re-initialization transport error \(ECONNREFUSED \/ connect\)/,
    );
    assert.match(
      (out[4] as { error: { message: string } }).error.message,
      /404 after re-initialization/,
    );
  }

  // 3. F06, F08, F19, F20: initialize errors, bad envelopes, batch failures, oversized response (header & stream), timeout, redirect
  {
    const scriptedResponses: Array<() => Promise<Response>> = [
      // init returns 400 valid JSON-RPC error -> forwarded, no session cached
      async () =>
        jsonRes(
          { jsonrpc: "2.0", id: 1, error: { code: -32602, message: "bad" } },
          400,
        ),
      // init returns 500 -> -32603
      async () => jsonRes({}, 500),
      // init returns invalid envelope -> -32603
      async () => jsonRes({ not: "jsonrpc" }, 200, { "Mcp-Session-Id": "s0" }),
      // init missing Mcp-Session-Id -> -32603
      async () =>
        jsonRes(
          { jsonrpc: "2.0", id: 4, result: { protocolVersion: "2025-06-18" } },
          200,
        ),
      // init network error -> -32603
      async () => {
        throw new TypeError("redirect error");
      },
      // init succeeds
      async () =>
        jsonRes(
          { jsonrpc: "2.0", id: 6, result: { protocolVersion: "2025-06-18" } },
          200,
          { "Mcp-Session-Id": "s1" },
        ),
      // request gets unexpected 202
      async () => new Response(null, { status: 202 }),
      // request gets non-JSON 200
      async () =>
        new Response("<html></html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        }),
      // request gets missing id on JSON-RPC object
      async () => jsonRes({ jsonrpc: "2.0", result: {} }),
      // request gets invalid XOR (both result and error)
      async () =>
        jsonRes({
          jsonrpc: "2.0",
          id: 9,
          result: {},
          error: { code: -1, message: "x" },
        }),
      // request gets id:null error on valid request
      async () =>
        jsonRes({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "bad" },
        }),
      // mixed batch gets malformed array (duplicate id / missing id / result with id:null)
      async () =>
        jsonRes([
          { jsonrpc: "2.0", id: 11, result: {} },
          { jsonrpc: "2.0", id: 11, result: {} },
        ]),
      // mixed batch gets HTTP 401 -> array of -32603 for each valid request id (notifications omitted)
      async () => jsonRes({ error: "Unauthorized" }, 401),
      // empty batch gets HTTP 500 -> single id:null -32603
      async () => jsonRes({ error: "fail" }, 500),
      // notification-only batch gets HTTP 500 -> stderr only
      async () => jsonRes({ error: "fail" }, 500),
      // oversized via Content-Length header
      async () =>
        new Response("x".repeat(200), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": "200",
          },
        }),
      // oversized via streaming body (no Content-Length)
      async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode("x".repeat(60)));
              c.enqueue(new TextEncoder().encode("x".repeat(60)));
              c.close();
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      // stalled body triggers unified requestTimeoutMs abort (no retry!)
      async () =>
        new Response(
          new ReadableStream({
            start() {
              // never closes until aborted
            },
            cancel() {
              throw new Error("response stream already failed");
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    ];
    let idx = 0;
    const { out, err } = await runScript(
      [
        JSON.stringify(makeInitPayload(1)),
        JSON.stringify(makeInitPayload(2)),
        JSON.stringify(makeInitPayload(3)),
        JSON.stringify(makeInitPayload(4)),
        JSON.stringify(makeInitPayload(5)),
        JSON.stringify(makeInitPayload(6)),
        JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" }),
        JSON.stringify({ jsonrpc: "2.0", id: 8, method: "ping" }),
        JSON.stringify({ jsonrpc: "2.0", id: "no-id", method: "ping" }),
        JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }),
        JSON.stringify({ jsonrpc: "2.0", id: 10, method: "ping" }),
        JSON.stringify([
          { jsonrpc: "2.0", id: 11, method: "ping" },
          { jsonrpc: "2.0", id: 12, method: "ping" },
        ]),
        JSON.stringify([
          { jsonrpc: "2.0", id: 13, method: "ping" },
          { jsonrpc: "2.0", method: "notifications/cancelled" },
          { jsonrpc: "2.0", id: 14, method: "ping" },
        ]),
        "[]",
        JSON.stringify([{ jsonrpc: "2.0", method: "notifications/cancelled" }]),
        JSON.stringify({ jsonrpc: "2.0", id: 15, method: "ping" }),
        JSON.stringify({ jsonrpc: "2.0", id: 16, method: "ping" }),
        JSON.stringify({ jsonrpc: "2.0", id: 17, method: "ping" }),
      ],
      async (_u, init) => {
        assert.equal(init?.redirect, "error");
        if (init?.method === "DELETE")
          return new Response(null, { status: 204 });
        const fn = scriptedResponses[idx++];
        return await fn();
      },
      { maxResponseBytes: 100, requestTimeoutMs: 40 },
    );
    assert.equal((out[0] as { error: { code: number } }).error.code, -32602);
    assert.equal((out[1] as { error: { code: number } }).error.code, -32603);
    assert.equal((out[2] as { error: { code: number } }).error.code, -32603);
    assert.equal((out[3] as { error: { code: number } }).error.code, -32603);
    assert.equal((out[4] as { error: { code: number } }).error.code, -32603);
    assert.equal((out[5] as { id: number }).id, 6);
    assert.equal((out[6] as { id: number; error: { code: number } }).id, 7);
    assert.equal((out[7] as { id: number; error: { code: number } }).id, 8);
    assert.equal(
      (out[8] as { id: string; error: { code: number } }).id,
      "no-id",
    );
    assert.equal((out[9] as { id: number; error: { code: number } }).id, 9);
    assert.equal((out[10] as { id: number; error: { code: number } }).id, 10);
    // Batch envelope failure maps to [11, 12]
    assert.deepEqual(
      (out[11] as Array<{ id: number }>).map((x) => x.id),
      [11, 12],
    );
    // Batch 401 maps to [13, 14] (notification omitted)
    assert.deepEqual(
      (out[12] as Array<{ id: number }>).map((x) => x.id),
      [13, 14],
    );
    // Empty batch failure -> single id:null
    assert.equal((out[13] as { id: null }).id, null);
    // Notification-only batch failure logged to stderr
    assert.match(err, /HTTP 500/);
    // Oversized header & stream mention PMGR_MCP_MAX_RESPONSE_BYTES
    assert.match(
      (out[14] as { error: { message: string } }).error.message,
      /PMGR_MCP_MAX_RESPONSE_BYTES/,
    );
    assert.match(
      (out[15] as { error: { message: string } }).error.message,
      /PMGR_MCP_MAX_RESPONSE_BYTES/,
    );
    // Stalled body aborted by timeout
    assert.equal((out[16] as { id: number; error: { code: number } }).id, 17);
  }

  // 4. Real HTTP 307 redirect rejected by fetch redirect:"error"
  {
    const redirectServer = createRawHttpServer((_req, res) => {
      res.writeHead(307, { Location: "http://127.0.0.1:9/evil" });
      res.end();
    });
    await new Promise<void>((r) => redirectServer.listen(0, "127.0.0.1", r));
    const port = (redirectServer.address() as { port: number }).port;
    try {
      const { out } = await runScript(
        [JSON.stringify(makeInitPayload(1))],
        fetch,
        { url: `http://127.0.0.1:${port}/mcp` },
      );
      assert.equal((out[0] as { error: { code: number } }).error.code, -32603);
    } finally {
      await new Promise<void>((r) => redirectServer.close(() => r()));
    }
  }

  // 5. P1-17: abnormal close drops unstarted queued lines, aborts in-flight request, sends DELETE
  {
    const input = new PassThrough();
    const output = new PassThrough();
    let seenCount = 0;
    let deleted = false;
    let firstAborted = false;
    let firstStarted!: () => void;
    const startedPromise = new Promise<void>((r) => {
      firstStarted = r;
    });

    const done = runMcpRemote({
      url: "http://127.0.0.1:3100/mcp",
      input,
      output,
      errorOutput: new PassThrough(),
      fetchImpl: async (_u, init) => {
        if (init?.method === "DELETE") {
          deleted = true;
          return new Response(null, { status: 204 });
        }
        seenCount += 1;
        if (seenCount === 1) {
          return jsonRes(
            {
              jsonrpc: "2.0",
              id: 1,
              result: { protocolVersion: "2025-06-18" },
            },
            200,
            { "Mcp-Session-Id": "s-abort" },
          );
        }
        firstStarted();
        return await new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener("abort", () => {
            firstAborted = true;
            rej(new Error("aborted"));
          });
        });
      },
    });

    input.write(`${JSON.stringify(makeInitPayload(1))}\n`);
    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`,
    );
    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" })}\n`,
    );
    await startedPromise;
    input.destroy();
    await done;

    assert.equal(seenCount, 2); // id 3 was dropped, never started
    assert.equal(firstAborted, true);
    assert.equal(deleted, true);
  }
});

test("HTTP MCP 500 error boundary, edge branches, and real child-process remote bridge", async () => {
  const { dir, dbPath } = makeTempDb(true);
  // 1. Unexpected internal error in HTTP handler returns 500 JSON-RPC -32603
  const brokenServer = await startMcpHttpServer({
    db: {} as ReturnType<typeof openLedger>,
    host: "127.0.0.1",
    port: 0,
  });
  try {
    // Force an unhandled error in handleHttpRequest by sending an invalid req.url?
    // Or trigger via tools/call throwing non-ValidationError? handleSingleMessage catches tool errors.
    // Instead, override URL path parsing? No: pass a broken `serverVersion` getter or invalid request?
    // Even simpler: test via broken `handleMcpPayload`? No, pass a mock db whose `transaction` isn't touched, wait:
    // `new URL(req.url, "http://localhost")` throws TypeError on `http://[::1`!
    const err500 = await rawHttpExchange(
      brokenServer.port,
      "GET http://[invalid HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    );
    assert.equal(err500.status, 500);
  } finally {
    await brokenServer.close();
  }

  // 2. Remaining remote bridge edge branches
  const jsonRes = (
    body: unknown,
    status = 200,
    headers: Record<string, string> = {},
  ) =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", ...headers },
    });

  {
    const input = new PassThrough();
    const output = new PassThrough();
    const out: unknown[] = [];
    output.on("data", (c) => {
      for (const l of c.toString("utf8").split("\n")) {
        if (l.trim()) out.push(JSON.parse(l));
      }
    });
    let call = 0;
    const done = runMcpRemote({
      url: "http://127.0.0.1:3100/mcp",
      input,
      output,
      errorOutput: new PassThrough(),
      maxLineBytes: 180,
      maxResponseBytes: 120,
      fetchImpl: async (_u, init) => {
        if (init?.method === "DELETE") throw new Error("delete failed");
        call += 1;
        // 1. init throws ValidationError via oversized response
        if (call === 1) {
          return new Response("x".repeat(200), {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "Content-Length": "200",
            },
          });
        }
        // 2. init succeeds
        if (call === 2) {
          return jsonRes(
            {
              jsonrpc: "2.0",
              id: 2,
              result: { protocolVersion: "2025-03-26" },
            },
            200,
            { "Mcp-Session-Id": "s1" },
          );
        }
        // 3. initial notifications/initialized throws network error -> DELETE (throws, swallowed) + clears sessionId
        if (call === 3) throw new Error("notif network fail");
        // 4. next notifications/initialized sees sessionId===null -> reinit init returns 500 (fails)
        if (call === 4) return jsonRes({}, 500);
        // 5. next notifications/initialized -> reinit init missing Mcp-Session-Id
        if (call === 5) return jsonRes({ jsonrpc: "2.0", result: {} }, 200);
        // 6-7. next notifications/initialized -> reinit succeeds (init + notif 202) and short-circuits!
        if (call === 6)
          return jsonRes(
            {
              jsonrpc: "2.0",
              id: 2,
              result: { protocolVersion: "2025-03-26" },
            },
            200,
            { "Mcp-Session-Id": "s3" },
          );
        if (call === 7) return new Response(null, { status: 202 });
        // 8. invalid-single gets HTTP 500 -> id:null -32603
        if (call === 8) return jsonRes({}, 500);
        // 9. notification gets 200 JSON instead of 202 -> envelope fails
        if (call === 9) return jsonRes({ jsonrpc: "2.0", id: 1, result: {} });
        // 10. batch gets wrong length array -> envelope fails
        if (call === 10)
          return jsonRes([{ jsonrpc: "2.0", id: 10, result: {} }]);
        // 11. batch gets invalid JSON-RPC item -> envelope fails
        if (call === 11)
          return jsonRes([
            "not-an-object",
            { jsonrpc: "2.0", id: 11, result: {} },
          ]);
        // 12. empty body (res.body === null) -> JSON.parse fails -> transport error
        if (call === 12)
          return new Response(null, {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        // 13. notification with params object gets 202
        return new Response(null, { status: 202 });
      },
    });

    // Multi-chunk oversized line spanning 3 chunks + recovery with trailing data in same chunk + 3-chunk valid line
    input.setEncoding("utf8");
    input.write("a".repeat(100));
    input.write("b".repeat(100));
    input.write("c".repeat(10));
    input.write('d\n{"jsonrpc":');
    input.write('"2.0","id":1,');
    input.write('"method":"initialize","params":{}}\n');
    input.write("e".repeat(100));
    input.write("f".repeat(100));
    input.write("g\n");
    input.write(JSON.stringify(makeInitPayload(2, "2025-03-26")) + "\n");
    input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    input.write("123\n");
    input.write('{"jsonrpc":"2.0","method":"notifications/cancelled"}\n');
    input.write(
      JSON.stringify([
        { jsonrpc: "2.0", id: 10, method: "ping" },
        { jsonrpc: "2.0", id: 11, method: "ping" },
      ]) + "\n",
    );
    input.write(
      JSON.stringify([
        { jsonrpc: "2.0", id: 12, method: "ping" },
        { jsonrpc: "2.0", id: 13, method: "ping" },
      ]) + "\n",
    );
    input.write('{"jsonrpc":"2.0","id":14,"method":"ping"}\n');
    input.write(
      '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}\n',
    );
    input.end();
    await done;

    assert.equal((out[0] as { error: { code: number } }).error.code, -32600);
    assert.match(
      (out[1] as { error: { message: string } }).error.message,
      /PMGR_MCP_MAX_RESPONSE_BYTES/,
    );
    assert.equal((out[2] as { error: { code: number } }).error.code, -32600);
    assert.equal((out[3] as { id: number }).id, 2);
  }

  // 3. writeStdout when output already ended + double finalize guard + empty/post-abort data
  {
    const input = new PassThrough();
    const output = new PassThrough();
    output.end();
    const done = runMcpRemote({
      url: "http://127.0.0.1:3100/mcp",
      input,
      output,
      errorOutput: new PassThrough(),
      fetchImpl: async () => jsonRes({ jsonrpc: "2.0", id: 1, result: {} }),
    });
    input.emit("data", Buffer.alloc(0));
    input.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
    input.emit("error", new Error("boom"));
    input.emit("data", Buffer.from("ignored\n"));
    output.emit("close");
    await done;
  }

  // 4. Real child-process `pmgr mcp --remote` over real process stdin/stdout/stderr
  const server = await startMcpHttpServer({
    dbPath,
    host: "127.0.0.1",
    port: 0,
    token: VALID_TOKEN,
  });
  try {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "src/cli.ts", "mcp", "--remote", server.url],
      {
        env: {
          ...process.env,
          PMGR_DB_PATH: join(dir, "nonexistent", "never-opened.sqlite"),
          PMGR_MCP_TOKEN: VALID_TOKEN,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => {
      stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c) => {
      stderr += c.toString("utf8");
    });
    child.stdin.write(`${JSON.stringify(makeInitPayload(1, "2025-06-18"))}\n`);
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    );
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_projects", arguments: {} } })}\n`,
    );
    child.stdin.end();
    const exitCode = await new Promise<number | null>((resolve) => {
      child.once("exit", resolve);
    });
    assert.equal(exitCode, 0, stderr);
    const lines = stdout
      .trim()
      .split("\n")
      .map(
        (l) =>
          JSON.parse(l) as {
            id: number;
            result?: { content: Array<{ text: string }> };
          },
      );
    assert.equal(lines.length, 2);
    assert.equal(lines[0].id, 1);
    assert.match(lines[1].result!.content[0].text, /alpha/);
    assert.match(stderr, /project-mgr MCP remote bridge ready/);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("LRU uses dispatch order and TTL is checked after reading the request body", async () => {
  const db = openLedger(":memory:");
  const server = await startMcpHttpServer({
    db,
    port: 0,
    maxSessions: 2,
    sessionTtlMs: 10,
  });
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  const post = (body: unknown, sid?: string) =>
    fetch(server.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(sid ? { "Mcp-Session-Id": sid } : {}),
      },
      body: JSON.stringify(body),
    });
  try {
    const a = (await post(makeInitPayload(1))).headers.get("mcp-session-id")!;
    const b = (await post(makeInitPayload(2))).headers.get("mcp-session-id")!;
    const ping = { jsonrpc: "2.0", id: 3, method: "ping" };
    assert.equal((await post(ping, a)).status, 200);
    await post(makeInitPayload(4));
    assert.equal((await post(ping, a)).status, 200);
    assert.equal((await post(ping, b)).status, 404);
    // Simulate time advancing between receiving headers and dispatching the body.
    server.server.once("request", () => {
      now += 11;
    });
    assert.equal((await post(ping, a)).status, 404);
  } finally {
    Date.now = realNow;
    await server.close();
    db.close();
  }
});

test("first mixed initialization batch retains write ordering during session recovery", async () => {
  const db = openLedger(":memory:");
  const server = await startMcpHttpServer({ db, port: 0 });
  const input = new PassThrough();
  const output = new PassThrough();
  const frames: unknown[] = [];
  output.on("data", (chunk) => frames.push(JSON.parse(chunk.toString())));
  let expired = false;
  const done = runMcpRemote({
    url: server.url,
    input,
    output,
    errorOutput: new PassThrough(),
    fetchImpl: async (url, init) => {
      if (
        init?.method === "POST" &&
        String(init.body).startsWith("[") &&
        !expired
      ) {
        expired = true;
        await fetch(url, { method: "DELETE", headers: init.headers });
      }
      return fetch(url, init);
    },
  });
  const create = (id: number, title: string) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "create_todo", arguments: { title } },
  });
  try {
    input.end(
      [
        makeInitPayload(1, "2025-03-26"),
        [
          create(2, "must not write"),
          { jsonrpc: "2.0", method: "notifications/initialized" },
          create(3, "must write"),
          42,
        ],
      ]
        .map((p) => JSON.stringify(p))
        .join("\n") + "\n",
    );
    await done;
    const batch = frames[1] as Array<{
      id: number | null;
      error?: { code: number };
      result?: unknown;
    }>;
    assert.deepEqual(
      batch.map((r) => r.id),
      [2, 3, null],
    );
    assert.equal(batch[0].error?.code, -32600);
    assert.ok(batch[1].result);
    assert.equal(batch[2].error?.code, -32600);
    assert.deepEqual(
      listTodos(db).map((todo) => todo.title),
      ["must write"],
    );
  } finally {
    await server.close();
    db.close();
  }
});

test("remote bridge validates recovery IDs, initial notification failures and batch-level errors", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const frames: unknown[] = [];
  output.on("data", (chunk) => frames.push(JSON.parse(chunk.toString())));
  const deleted: string[] = [];
  const json = (body: unknown, sid?: string) =>
    new Response(JSON.stringify(body), {
      headers: {
        "Content-Type": "application/json",
        ...(sid ? { "Mcp-Session-Id": sid } : {}),
      },
    });
  const init = (id: number, sid: string) =>
    json(
      { jsonrpc: "2.0", id, result: { protocolVersion: "2025-03-26" } },
      sid,
    );
  const invalidBatch = {
    jsonrpc: "2.0",
    id: null,
    error: { code: -32600, message: "Invalid Request" },
  };
  const replies = [
    () => init(1, "one"),
    () => json({ jsonrpc: "2.0", id: 77, result: {} }), // invalid initial notification response
    () => init(99, "wrong"), // mismatched recovery initialize ID
    () => init(1, "three"),
    () => new Response(null, { status: 202 }),
    () => new Response(null, { status: 404 }), // already recovered once for this message
    () => init(1, "four"),
    () => new Response(null, { status: 202 }),
    () => json(invalidBatch), // a valid batch cannot be collapsed into a null-ID error
    () => json(invalidBatch), // but oversized batch can
    () =>
      json([
        { jsonrpc: "2.0", id: 6, result: {} },
        { jsonrpc: "2.0", id: 6, result: {} },
      ]),
    () => new Response(null, { status: 404 }),
    () => init(1, "five"),
    () => new Response(null, { status: 202 }),
    () => new Response(null, { status: 404 }), // second 404 after recovery from an active session
  ];
  let idx = 0;
  const done = runMcpRemote({
    url: "http://127.0.0.1:3100/mcp",
    input,
    output,
    errorOutput: new PassThrough(),
    fetchImpl: async (_url, req) => {
      if (req?.method === "DELETE") {
        deleted.push((req.headers as Record<string, string>)["Mcp-Session-Id"]);
        return new Response(null, { status: 204 });
      }
      assert.ok(idx < replies.length);
      return replies[idx++]();
    },
  });
  const ping = (id: number) => ({ jsonrpc: "2.0", id, method: "ping" });
  input.end(
    [
      makeInitPayload(1, "2025-03-26"),
      { jsonrpc: "2.0", method: "notifications/initialized" },
      ping(2),
      ping(3),
      [ping(4), ping(5)],
      Array.from({ length: 21 }, (_, index) => ping(10 + index)),
      [ping(6), ping(7)],
      ping(8),
    ]
      .map((p) => JSON.stringify(p))
      .join("\n") + "\n",
  );
  await done;
  assert.equal(idx, replies.length);
  assert.deepEqual(deleted, ["one", "wrong"]);
  assert.equal((frames[1] as { id: number }).id, 2);
  assert.equal((frames[2] as { id: number }).id, 3);
  assert.deepEqual(
    (frames[3] as Array<{ id: number; error: { code: number } }>).map((r) => [
      r.id,
      r.error.code,
    ]),
    [
      [4, -32603],
      [5, -32603],
    ],
  );
  assert.deepEqual(frames[4], invalidBatch);
  assert.deepEqual(
    (frames[5] as Array<{ id: number; error: { code: number } }>).map((r) => [
      r.id,
      r.error.code,
    ]),
    [
      [6, -32603],
      [7, -32603],
    ],
  );
  assert.match(
    (frames[6] as { error: { message: string } }).error.message,
    /404 after re-initialization/,
  );
});

test("remote bridge bounds notification response bodies and cleans up invalid handshakes", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const diagnostics = new PassThrough();
  let errors = "";
  diagnostics.on("data", (chunk) => {
    errors += chunk.toString();
  });
  let postCount = 0;
  const deleted: string[] = [];
  const done = runMcpRemote({
    url: "http://127.0.0.1:3100/mcp",
    input,
    output,
    errorOutput: diagnostics,
    maxResponseBytes: 120,
    fetchImpl: async (_url, req) => {
      if (req?.method === "DELETE") {
        deleted.push((req.headers as Record<string, string>)["Mcp-Session-Id"]);
        return new Response("x".repeat(200), { status: 200 });
      }
      postCount++;
      if (postCount === 1 || postCount === 3 || postCount === 5) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { protocolVersion: "2025-06-18" },
          }),
          {
            headers: {
              "Content-Type": "application/json",
              "Mcp-Session-Id": String(postCount),
            },
          },
        );
      }
      if (postCount === 2)
        return new Response("x".repeat(121), { status: 202 });
      if (postCount === 6) return new Response(null, { status: 202 });
      // A 202 with a nonempty body also fails recovery.
      return new Response("x", { status: 202 });
    },
  });
  input.end(
    [
      makeInitPayload(1),
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "ping" },
      { jsonrpc: "2.0", id: 3, method: "ping" },
    ]
      .map((p) => JSON.stringify(p))
      .join("\n") + "\n",
  );
  await done;
  assert.equal(postCount, 7);
  assert.deepEqual(deleted, ["1", "3", "5"]);
  assert.match(errors, /PMGR_MCP_MAX_RESPONSE_BYTES/);
});

test("bridge shutdown interrupts a pending 404 recovery and normal EOF flushes stdout before DELETE", async () => {
  const idle = new PassThrough();
  let idleRequests = 0;
  const idleDone = runMcpRemote({
    url: "http://127.0.0.1:3100/mcp",
    input: idle,
    output: new PassThrough(),
    errorOutput: new PassThrough(),
    fetchImpl: async () => {
      idleRequests++;
      return new Response(null, { status: 500 });
    },
  });
  idle.destroy();
  await idleDone;
  assert.equal(idleRequests, 0);
  for (const abort of [true, false]) {
    const input = new PassThrough();
    let flushed = false;
    const output = new Writable({
      write(_chunk, _encoding, callback) {
        setImmediate(() => {
          flushed = true;
          callback();
        });
      },
    });
    let posts = 0;
    let deleted = false;
    let deletedAfterFlush = false;
    const done = runMcpRemote({
      url: "http://127.0.0.1:3100/mcp",
      input,
      output,
      errorOutput: new PassThrough(),
      fetchImpl: async (_url, req) => {
        if (req?.method === "DELETE") {
          deleted = true;
          deletedAfterFlush = flushed;
          return new Response(null, { status: 204 });
        }
        posts++;
        if (posts === 1)
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: { protocolVersion: "2025-06-18" },
            }),
            {
              headers: {
                "Content-Type": "application/json",
                "Mcp-Session-Id": "test-session",
              },
            },
          );
        return new Response(
          new ReadableStream({
            cancel() {
              input.emit("close");
            },
          }),
          { status: 404 },
        );
      },
    });
    input.write(JSON.stringify(makeInitPayload(1)) + "\n");
    if (abort)
      input.write(
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) + "\n",
      );
    else input.end();
    await done;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(posts, abort ? 2 : 1);
    assert.equal(flushed, true);
    if (!abort) {
      assert.equal(deleted, true);
      assert.equal(deletedAfterFlush, true);
    }
    input.destroy();
  }
});

test("remote bridge logs safe transport error codes to stderr without leaking secrets or arbitrary messages", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  const out: Array<{ id: number; error: { code: number; message: string } }> =
    [];
  let errText = "";
  output.on("data", (c) => {
    for (const line of c.toString("utf8").split("\n")) {
      if (line.trim()) out.push(JSON.parse(line));
    }
  });
  errorOutput.on("data", (c) => {
    errText += c.toString("utf8");
  });

  let call = 0;
  const done = runMcpRemote({
    url: "http://127.0.0.1:3100/mcp",
    token: VALID_TOKEN,
    input,
    output,
    errorOutput,
    fetchImpl: async () => {
      call += 1;
      if (call === 1) {
        const inner = Object.assign(
          new Error("connect EHOSTUNREACH 192.168.31.52:3100"),
          {
            code: "EHOSTUNREACH",
            syscall: "connect",
          },
        );
        throw new TypeError("fetch failed", { cause: inner });
      }
      if (call === 2) {
        const circular: { code: string; cause?: unknown } = { code: "EPERM" };
        circular.cause = circular;
        throw circular;
      }
      if (call === 3) {
        throw new TypeError("secret-token-should-not-leak");
      }
      if (call === 4) throw "raw-non-error-secret";
      if (call === 5) {
        throw Object.assign(new Error("synthetic detail"), {
          code: "SYNTHETIC_PRIVATE_VALUE",
          syscall: "synthetic-private-value\nforged log line",
          name: "synthetic-private-name",
        });
      }
      if (call === 6) throw new ValidationError("synthetic-private-detail");
      if (call === 7) {
        throw Object.assign(new Error("synthetic detail"), {
          name: "synthetic-private-name",
        });
      }
      throw {
        get cause() {
          throw new Error("synthetic-private-detail");
        },
      };
    },
  });

  input.write(`${JSON.stringify(makeInitPayload(1))}\n`);
  input.write(`${JSON.stringify(makeInitPayload(2))}\n`);
  input.write(`${JSON.stringify(makeInitPayload(3))}\n`);
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" })}\n`);
  input.write(`${JSON.stringify(makeInitPayload(5))}\n`);
  input.write(`${JSON.stringify(makeInitPayload(6))}\n`);
  input.write(`${JSON.stringify(makeInitPayload(7))}\n`);
  input.write(`${JSON.stringify(makeInitPayload(8))}\n`);
  input.end();
  await done;

  assert.equal(out.length, 8);
  assert.equal(
    out[0].error.message,
    "Remote MCP initialize transport error (EHOSTUNREACH / connect)",
  );
  assert.equal(
    out[1].error.message,
    "Remote MCP initialize transport error (EPERM)",
  );
  assert.equal(
    out[2].error.message,
    "Remote MCP initialize transport error (TypeError)",
  );
  assert.equal(out[3].error.message, "Remote MCP transport error");
  for (const response of out.slice(4)) {
    assert.equal(
      response.error.message,
      "Remote MCP initialize transport error",
    );
  }
  assert.match(errText, /EHOSTUNREACH \/ connect/);
  assert.match(errText, /\(EPERM\)/);
  assert.match(errText, /\(TypeError\)/);
  assert.doesNotMatch(errText, /secret-token-should-not-leak/);
  assert.doesNotMatch(errText, /raw-non-error-secret/);
  assert.doesNotMatch(errText, /synthetic.private|forged log line/i);
  assert.doesNotMatch(errText, new RegExp(VALID_TOKEN));
});
