import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import {
  closeSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  callRemoteMcpTool,
  databasePath,
  openLedger,
  readBoundedConfigBuffer,
  run,
  startMcpHttpServer,
  ValidationError,
} from "../src/index.js";

const ENV_KEYS = [
  "PMGR_DB_PATH",
  "PMGR_REMOTE_URL",
  "PMGR_MCP_TOKEN",
  "PMGR_MCP_MAX_RESPONSE_BYTES",
  "PMGR_CONFIG_PATH",
  "HOME",
] as const;

type EnvSnapshot = Partial<Record<(typeof ENV_KEYS)[number], string>>;

function withEnv<T>(
  overrides: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const saved: EnvSnapshot = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    if (Object.prototype.hasOwnProperty.call(overrides, key)) {
      const value = overrides[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const restore = () => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };
  try {
    const out = fn();
    if (out && typeof (out as Promise<T>).then === "function") {
      return (out as Promise<T>).finally(restore);
    }
    restore();
    return Promise.resolve(out);
  } catch (error) {
    restore();
    return Promise.reject(error);
  }
}

async function execCli(args: string[]): Promise<string> {
  let out = "";
  await run(args, (chunk) => {
    out += chunk;
  });
  return out;
}

function normalizeDynamic(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeDynamic);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (
        k === "uid" ||
        k === "targetUid" ||
        k === "byUid" ||
        k === "previousUid" ||
        k === "entryUid" ||
        k === "nextStepsSourceUid"
      ) {
        out[k] = v === null ? null : "<uid>";
      } else if (k === "nextTodoUids" && Array.isArray(v)) {
        out[k] = v.map(() => "<uid>");
      } else if (
        k === "recordedAt" ||
        k === "createdAt" ||
        k === "completedAt"
      ) {
        out[k] = v === null ? null : "<ts>";
      } else {
        out[k] = normalizeDynamic(v);
      }
    }
    return out;
  }
  return value;
}

function normalizeTextUids(text: string): string {
  return text.replace(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
    "<uid>",
  );
}

test("config file reading, strict parsing, precedence, credential binding, and zero-leak errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pmgr-cfg-"));
  const sentinelSecret = "SuperSecretToken_9f8e7d6c5b4a3210_LeakCheck";
  try {
    // 1. Direct unit checks on readBoundedConfigBuffer: short-read loop, fstat error, read error, growing file.
    const samplePath = join(dir, "sample.env");
    writeFileSync(samplePath, "PMGR_DB_PATH=/tmp/a.sqlite\n", "utf8");
    const fd = openSync(samplePath, "r");
    try {
      let calls = 0;
      const chunks = [
        Buffer.from("PMGR_DB_PATH="),
        Buffer.from("/tmp/a.sqlite\n"),
      ];
      const combined = readBoundedConfigBuffer(
        fd,
        samplePath,
        (_fd, buf, off) => {
          const idx = calls;
          calls += 1;
          if (idx >= chunks.length) return 0;
          const c = chunks[idx];
          c.copy(buf, off);
          return c.length;
        },
      );
      assert.equal(combined.toString("utf8"), "PMGR_DB_PATH=/tmp/a.sqlite\n");
      assert.equal(calls, 3);

      // Growing file exceeding 64 KiB during readSync loop.
      assert.throws(
        () =>
          readBoundedConfigBuffer(fd, samplePath, (_fd, buf, off, len) => {
            buf.fill(0x41, off, off + len);
            return len;
          }),
        /exceeds 64 KiB limit/,
      );

      // readSync throwing error with and without errno code.
      assert.throws(
        () =>
          readBoundedConfigBuffer(fd, samplePath, () => {
            const err = Object.assign(new Error("boom"), { code: "EIO" });
            throw err;
          }),
        /\(EIO\)/,
      );
      assert.throws(
        () =>
          readBoundedConfigBuffer(fd, samplePath, () => {
            throw "plain-string-error";
          }),
        /\(IO_ERROR\)/,
      );
    } finally {
      closeSync(fd);
    }
    // Invalid fd triggers fstatSync error.
    assert.throws(
      () => readBoundedConfigBuffer(-1, samplePath),
      /Cannot read project-mgr config/,
    );

    // 2. Non-blocking FIFO test (must fail closed immediately without hanging).
    const fifoPath = join(dir, "config.fifo");
    const mkfifo = spawnSync("mkfifo", [fifoPath], { encoding: "utf8" });
    assert.equal(mkfifo.status, 0, mkfifo.stderr);
    await withEnv(
      {
        PMGR_DB_PATH: undefined,
        PMGR_REMOTE_URL: undefined,
        PMGR_CONFIG_PATH: fifoPath,
      },
      async () => {
        await assert.rejects(() => execCli(["current"]), /not a regular file/);
      },
    );

    // 3. Oversized (> 64 KiB), directory, missing required config, empty PMGR_CONFIG_PATH.
    const bigPath = join(dir, "big.env");
    writeFileSync(bigPath, "A".repeat(65_537));
    const subDir = join(dir, "as-dir");
    mkdirSync(subDir);

    for (const [envOverrides, pattern] of [
      [{ PMGR_CONFIG_PATH: "" }, /PMGR_CONFIG_PATH must be a non-empty string/],
      [{ PMGR_CONFIG_PATH: join(dir, "missing.env") }, /\(ENOENT\)/],
      [{ PMGR_CONFIG_PATH: subDir }, /not a regular file/],
      [{ PMGR_CONFIG_PATH: bigPath }, /exceeds 64 KiB limit/],
      [
        {
          PMGR_DB_PATH: join(dir, "a.sqlite"),
          PMGR_REMOTE_URL: "http://127.0.0.1:3100/mcp",
        },
        /cannot set both PMGR_DB_PATH and PMGR_REMOTE_URL/,
      ],
      [
        { PMGR_REMOTE_URL: "   " },
        /PMGR_REMOTE_URL must be a non-empty string/,
      ],
    ] as const) {
      await withEnv(
        {
          PMGR_DB_PATH: undefined,
          PMGR_REMOTE_URL: undefined,
          PMGR_CONFIG_PATH: undefined,
          ...envOverrides,
        },
        async () => {
          await assert.rejects(() => execCli(["current"]), pattern);
        },
      );
    }

    // 4. Default ~/.config/project-mgr/config.env ENOENT vs non-ENOENT (directory).
    const cleanHome = join(dir, "home-clean");
    mkdirSync(cleanHome);
    await withEnv(
      {
        HOME: cleanHome,
        PMGR_DB_PATH: undefined,
        PMGR_REMOTE_URL: undefined,
        PMGR_CONFIG_PATH: undefined,
      },
      async () => {
        // Missing default config falls through cleanly to default local DB check.
        await assert.rejects(
          () => execCli(["current"]),
          /Ledger database not found/,
        );
      },
    );
    const badDefaultDir = join(
      cleanHome,
      ".config",
      "project-mgr",
      "config.env",
    );
    mkdirSync(badDefaultDir, { recursive: true });
    await withEnv(
      {
        HOME: cleanHome,
        PMGR_DB_PATH: undefined,
        PMGR_REMOTE_URL: undefined,
        PMGR_CONFIG_PATH: undefined,
      },
      async () => {
        await assert.rejects(() => execCli(["current"]), /not a regular file/);
      },
    );
    rmSync(badDefaultDir, { recursive: true });
    symlinkSync(join(dir, "missing-file"), badDefaultDir);
    await withEnv(
      {
        HOME: cleanHome,
        PMGR_DB_PATH: undefined,
        PMGR_REMOTE_URL: undefined,
        PMGR_CONFIG_PATH: undefined,
      },
      async () => {
        await assert.rejects(
          () => execCli(["add", "--project", "p", "--summary", "s"]),
          /Cannot read project-mgr config.*ENOENT/,
        );
      },
    );

    // 5. Strict .env syntax & semantic errors + zero-leak verification.
    const invalidConfigs: Array<[Buffer | string, RegExp]> = [
      [Buffer.from([0xff, 0xfe, 0x00]), /invalid UTF-8/],
      [`BROKEN_${sentinelSecret}\n`, /line 1: missing '='/],
      [`=${sentinelSecret}\n`, /line 1: empty key/],
      [`${sentinelSecret}=value\n`, /line 1: unknown key/],
      [
        `PMGR_REMOTE_URL=http://127.0.0.1:3100/mcp\nPMGR_REMOTE_URL=http://127.0.0.1:3101/mcp\n`,
        /line 2: duplicate key/,
      ],
      [`PMGR_MCP_TOKEN="${sentinelSecret}\n`, /line 1: unclosed quote/],
      [`PMGR_MCP_TOKEN='\n`, /line 1: unclosed quote/],
      [`PMGR_MCP_TOKEN=   \n`, /line 1: empty value/],
      [`PMGR_MCP_TOKEN=""\n`, /line 1: empty value/],
      [
        `PMGR_DB_PATH=${join(dir, "x.sqlite")}\nPMGR_REMOTE_URL=http://127.0.0.1:3100/mcp\n`,
        /cannot set both PMGR_DB_PATH and PMGR_REMOTE_URL/,
      ],
      [`PMGR_MCP_TOKEN=${sentinelSecret}\n`, /require PMGR_REMOTE_URL/],
      [`PMGR_MCP_MAX_RESPONSE_BYTES=1024\n`, /require PMGR_REMOTE_URL/],
      [`PMGR_DB_PATH=./relative.sqlite\n`, /must be an absolute path/],
      [`PMGR_DB_PATH=:memory:\n`, /must be an absolute path/],
    ];
    for (let i = 0; i < invalidConfigs.length; i += 1) {
      const [content, expected] = invalidConfigs[i];
      const cfgPath = join(dir, `bad-${i}.env`);
      writeFileSync(cfgPath, content);
      await withEnv(
        {
          PMGR_DB_PATH: undefined,
          PMGR_REMOTE_URL: undefined,
          PMGR_CONFIG_PATH: cfgPath,
        },
        async () => {
          let err: unknown;
          try {
            await execCli(["current"]);
          } catch (caught) {
            err = caught;
          }
          assert.ok(
            err instanceof ValidationError,
            `case ${i} should throw ValidationError`,
          );
          assert.match(err.message, expected);
          assert.equal(
            err.message.includes(sentinelSecret),
            false,
            `case ${i} leaked secret in error: ${err.message}`,
          );
        },
      );
    }

    // 6. Help, version, and pmgr mcp ignore broken PMGR_CONFIG_PATH.
    const brokenCfg = join(dir, "broken.env");
    writeFileSync(brokenCfg, "NOT_A_VALID_LINE");
    await withEnv(
      {
        PMGR_DB_PATH: undefined,
        PMGR_REMOTE_URL: undefined,
        PMGR_CONFIG_PATH: brokenCfg,
      },
      async () => {
        const helpText = await execCli(["--help"]);
        assert.match(helpText, /PMGR_REMOTE_URL/);
        assert.match(helpText, /PMGR_CONFIG_PATH/);
        const ver = await execCli(["--version"]);
        assert.ok(ver.trim().length > 0);
        // pmgr mcp --remote validates URL directly without touching PMGR_CONFIG_PATH.
        await assert.rejects(
          () => run(["mcp", "--remote", "ftp://bad"]) as Promise<void>,
          /http:\/\/ or https:\/\//,
        );
      },
    );

    // 7. Explicit PMGR_DB_PATH ignores broken config.env.
    const localDb = join(dir, "explicit-local.sqlite");
    openLedger(localDb).close();
    await withEnv(
      {
        PMGR_DB_PATH: localDb,
        PMGR_REMOTE_URL: undefined,
        PMGR_CONFIG_PATH: brokenCfg,
      },
      async () => {
        assert.equal(await execCli(["current", "--json"]), "[]\n");
      },
    );

    // 8. config.env with BOM, comments, quotes, and local absolute PMGR_DB_PATH drives local CLI + migrate.
    const cfgDb = join(dir, "cfg-local.sqlite");
    openLedger(cfgDb).close();
    const localCfgPath = join(dir, "local.env");
    writeFileSync(
      localCfgPath,
      `\ufeff# comment line\n\nPMGR_DB_PATH="${cfgDb}"\n`,
      "utf8",
    );
    await withEnv(
      {
        PMGR_DB_PATH: undefined,
        PMGR_REMOTE_URL: undefined,
        PMGR_CONFIG_PATH: localCfgPath,
      },
      async () => {
        assert.equal(await execCli(["current", "--json"]), "[]\n");
        const migrateJson = JSON.parse(
          await execCli(["migrate", "--json"]),
        ) as {
          dbPath: string;
          schemaVersion: number;
        };
        assert.equal(migrateJson.dbPath, databasePath(cfgDb));
        const migrateText = await execCli(["migrate"]);
        assert.ok(migrateText.includes(cfgDb));
      },
    );

    // 9. Empty/comment-only config.env falls back to default local SQLite.
    const emptyCfgPath = join(dir, "empty.env");
    writeFileSync(emptyCfgPath, "# only comments\n\n");
    const emptyHome = join(dir, "home-empty");
    mkdirSync(emptyHome);
    await withEnv(
      {
        HOME: emptyHome,
        PMGR_DB_PATH: undefined,
        PMGR_REMOTE_URL: undefined,
        PMGR_CONFIG_PATH: emptyCfgPath,
      },
      async () => {
        await assert.rejects(
          () => execCli(["current"]),
          /Ledger database not found/,
        );
      },
    );

    // 10. Strict bidirectional same-source credential binding.
    const tokenA = "a".repeat(32);
    const tokenB = "b".repeat(32);
    const dbA = join(dir, "srv-a.sqlite");
    openLedger(dbA).close();
    const srvA = await startMcpHttpServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: dbA,
      token: tokenA,
    });
    const remoteCfgNoToken = join(dir, "remote-no-token.env");
    writeFileSync(remoteCfgNoToken, `PMGR_REMOTE_URL='${srvA.url}'\n`);
    const remoteCfgWithToken = join(dir, "remote-with-token.env");
    writeFileSync(
      remoteCfgWithToken,
      `PMGR_REMOTE_URL=${srvA.url}\nPMGR_MCP_TOKEN=${tokenA}\nPMGR_MCP_MAX_RESPONSE_BYTES=1048576\n`,
    );
    const defaultCfgHome = join(dir, "home-with-cfg");
    mkdirSync(join(defaultCfgHome, ".config", "project-mgr"), {
      recursive: true,
    });
    writeFileSync(
      join(defaultCfgHome, ".config", "project-mgr", "config.env"),
      `PMGR_REMOTE_URL=${srvA.url}\nPMGR_MCP_TOKEN=${tokenA}\n`,
    );
    try {
      // (a) config.env URL without token must NOT borrow ambient process.env.PMGR_MCP_TOKEN.
      await withEnv(
        {
          PMGR_DB_PATH: undefined,
          PMGR_REMOTE_URL: undefined,
          PMGR_MCP_TOKEN: tokenA,
          PMGR_CONFIG_PATH: remoteCfgNoToken,
        },
        async () => {
          await assert.rejects(
            () => execCli(["current", "--json"]),
            /authentication failed \(HTTP 401\)/,
          );
        },
      );
      // (b) env PMGR_REMOTE_URL without env token must NOT borrow token from ~/.config/project-mgr/config.env.
      await withEnv(
        {
          HOME: defaultCfgHome,
          PMGR_DB_PATH: undefined,
          PMGR_REMOTE_URL: srvA.url,
          PMGR_MCP_TOKEN: undefined,
          PMGR_CONFIG_PATH: undefined,
        },
        async () => {
          await assert.rejects(
            () => execCli(["current", "--json"]),
            /authentication failed \(HTTP 401\)/,
          );
        },
      );
      // (c) env PMGR_REMOTE_URL + env PMGR_MCP_TOKEN + PMGR_MCP_MAX_RESPONSE_BYTES works.
      await withEnv(
        {
          PMGR_DB_PATH: undefined,
          PMGR_REMOTE_URL: srvA.url,
          PMGR_MCP_TOKEN: tokenA,
          PMGR_MCP_MAX_RESPONSE_BYTES: "1048576",
          PMGR_CONFIG_PATH: undefined,
        },
        async () => {
          assert.equal(await execCli(["current", "--json"]), "[]\n");
        },
      );
      // (d) config.env URL + config.env token ignores unrelated ambient PMGR_MCP_TOKEN=tokenB.
      await withEnv(
        {
          PMGR_DB_PATH: undefined,
          PMGR_REMOTE_URL: undefined,
          PMGR_MCP_TOKEN: tokenB,
          PMGR_CONFIG_PATH: remoteCfgWithToken,
        },
        async () => {
          assert.equal(await execCli(["current", "--json"]), "[]\n");
        },
      );
      // Verify the real executable path uses the central config in a fresh process.
      await withEnv(
        {
          HOME: defaultCfgHome,
          PMGR_DB_PATH: undefined,
          PMGR_REMOTE_URL: undefined,
          PMGR_CONFIG_PATH: undefined,
          PMGR_MCP_TOKEN: undefined,
        },
        async () => {
          const { stdout, stderr } = await promisify(execFile)(
            process.execPath,
            [
              "--import",
              "tsx",
              fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
              "current",
              "--json",
            ],
          );
          assert.equal(stdout, "[]\n");
          assert.equal(stderr, "");
        },
      );
      // (e) Local-only commands fail closed in remote mode.
      await withEnv(
        {
          PMGR_DB_PATH: undefined,
          PMGR_REMOTE_URL: undefined,
          PMGR_CONFIG_PATH: remoteCfgWithToken,
        },
        async () => {
          for (const cmd of [
            ["import", "x.json"],
            ["export"],
            ["migrate"],
            ["serve", "--no-open"],
          ]) {
            await assert.rejects(
              () => execCli(cmd),
              /local-ledger command and cannot run in remote mode/,
            );
          }
        },
      );
    } finally {
      await srvA.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("end-to-end parity across all 13 CLI commands (local vs remote startMcpHttpServer)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pmgr-parity-"));
  const localDbPath = join(dir, "local.sqlite");
  const remoteDbPath = join(dir, "remote.sqlite");
  const token = "p".repeat(32);

  // Seed both independent ledgers with one identical legacy snapshot (for todo-convert parity).
  for (const dbPath of [localDbPath, remoteDbPath]) {
    const db = openLedger(dbPath);
    db.prepare(
      "INSERT INTO projects (slug, display_name, created_at) VALUES ('legacy', 'legacy', '2026-08-01T00:00:00.000Z')",
    ).run();
    const pid = (
      db.prepare("SELECT id FROM projects WHERE slug = 'legacy'").get() as {
        id: number;
      }
    ).id;
    db.prepare(
      `INSERT INTO status_entries (uid, project_id, status, summary, next_steps_json, blockers_json, decisions_json, tags_json, occurred_at, recorded_at, source)
       VALUES ('11111111-1111-4111-8111-111111111111', ?, 'active', 'Legacy seed', '["Legacy task A","Legacy task B"]', '[]', '[]', '[]', '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z', 'human')`,
    ).run(pid);
    db.close();
  }

  const server = await startMcpHttpServer({
    host: "127.0.0.1",
    port: 0,
    dbPath: remoteDbPath,
    token,
  });
  const remoteCfg = join(dir, "remote.env");
  writeFileSync(
    remoteCfg,
    `PMGR_REMOTE_URL=${server.url}\nPMGR_MCP_TOKEN=${token}\n`,
  );

  const runLocal = (args: string[]) =>
    withEnv(
      {
        PMGR_DB_PATH: localDbPath,
        PMGR_REMOTE_URL: undefined,
        PMGR_CONFIG_PATH: undefined,
      },
      () => execCli(args),
    );
  const runRemote = (args: string[]) =>
    withEnv(
      {
        PMGR_DB_PATH: undefined,
        PMGR_REMOTE_URL: undefined,
        PMGR_CONFIG_PATH: remoteCfg,
      },
      () => execCli(args),
    );

  const assertParityJson = async (args: string[]) => {
    const localOut = await runLocal(args);
    const remoteOut = await runRemote(args);
    assert.deepEqual(
      normalizeDynamic(JSON.parse(remoteOut)),
      normalizeDynamic(JSON.parse(localOut)),
      `JSON parity mismatch for: ${args.join(" ")}`,
    );
    return {
      local: JSON.parse(localOut) as unknown,
      remote: JSON.parse(remoteOut) as unknown,
    };
  };

  const assertParityText = async (args: string[]) => {
    const localOut = await runLocal(args);
    const remoteOut = await runRemote(args);
    assert.equal(
      normalizeTextUids(remoteOut),
      normalizeTextUids(localOut),
      `Text parity mismatch for: ${args.join(" ")}`,
    );
  };

  try {
    // 1. set-project (create, update, clear-description, clear-notes, and conflict errors).
    await assertParityJson([
      "set-project",
      "--project",
      "demo",
      "--display-name",
      "Demo App",
      "--description",
      "Initial desc",
      "--notes",
      "Initial notes",
      "--json",
    ]);
    await assertParityJson(["projects", "--json"]);
    await assertParityText(["list"]);
    await assertParityJson([
      "set-project",
      "--project",
      "demo",
      "--clear-description",
      "--clear-notes",
      "--json",
    ]);
    await assertParityJson(["projects", "--query", "demo", "--json"]);
    await assert.rejects(
      () =>
        runRemote([
          "set-project",
          "--project",
          "demo",
          "--description",
          "x",
          "--clear-description",
        ]),
      /cannot specify both --description and --clear-description/,
    );
    await assert.rejects(
      () =>
        runRemote([
          "set-project",
          "--project",
          "demo",
          "--notes",
          "x",
          "--clear-notes",
        ]),
      /cannot specify both --notes and --clear-notes/,
    );

    // 2. add: omitted status -> completed, " DONE " -> completed, rejects ACTIVE / " active " / --description / --notes / --next + --next-todo.
    await assertParityJson([
      "add",
      "--project",
      "demo",
      "--summary",
      "Default status entry",
      "--at",
      "2026-08-02T00:00:00Z",
      "--external-ref",
      "demo-1",
      "--json",
    ]);
    await assertParityJson([
      "add",
      "--project",
      "demo",
      "--status",
      " DONE ",
      "--summary",
      "Done alias entry",
      "--at",
      "2026-08-02T01:00:00Z",
      "--json",
    ]);
    for (const badStatus of ["ACTIVE", " active "]) {
      await assert.rejects(
        () =>
          runLocal([
            "add",
            "--project",
            "demo",
            "--status",
            badStatus,
            "--summary",
            "bad",
          ]),
        ValidationError,
      );
      await assert.rejects(
        () =>
          runRemote([
            "add",
            "--project",
            "demo",
            "--status",
            badStatus,
            "--summary",
            "bad",
          ]),
        ValidationError,
      );
    }
    await assert.rejects(
      () =>
        runRemote([
          "add",
          "--project",
          "demo",
          "--status",
          "active",
          "--summary",
          "x",
          "--description",
          "no",
        ]),
      /--description and --notes are not supported on pmgr add in remote mode/,
    );
    await assert.rejects(
      () =>
        runRemote([
          "add",
          "--project",
          "demo",
          "--status",
          "active",
          "--summary",
          "x",
          "--notes",
          "no",
        ]),
      /--description and --notes are not supported on pmgr add in remote mode/,
    );
    await assert.rejects(
      () =>
        runRemote([
          "add",
          "--project",
          "demo",
          "--status",
          "active",
          "--summary",
          "x",
          "--next",
          "a",
          "--next-todo",
          "11111111-1111-4111-8111-111111111111",
        ]),
      /cannot combine --next and --next-todo/,
    );

    // 3. todo-add, todo-update (with --clear-*), todos, add --next / --next-todo / --done-todo / --cancel-todo / --replace-next / --completes.
    const addedTodo = (await assertParityJson([
      "todo-add",
      "--project",
      "demo",
      "--title",
      "Ship CLI remote",
      "--content",
      "Details",
      "--start-at",
      "2026-08-03T01:00:00Z",
      "--due-at",
      "2026-08-03T02:00:00Z",
      "--json",
    ])) as { local: { uid: string }; remote: { uid: string } };

    const localTodo2 = JSON.parse(
      await runLocal([
        "todo-add",
        "--project",
        "demo",
        "--title",
        "Cancel me",
        "--json",
      ]),
    ) as { uid: string };
    const remoteTodo2 = JSON.parse(
      await runRemote([
        "todo-add",
        "--project",
        "demo",
        "--title",
        "Cancel me",
        "--json",
      ]),
    ) as { uid: string };

    // Pin both Todos via --next-todo in status compatible form (`pmgr status add`).
    const localSnap = JSON.parse(
      await runLocal([
        "status",
        "add",
        "--project",
        "demo",
        "--status",
        "active",
        "--summary",
        "Pinned work",
        "--progress",
        "In progress",
        "--blocker",
        "None",
        "--decision",
        "Use HTTP MCP",
        "--tag",
        "remote",
        "--next-todo",
        addedTodo.local.uid,
        "--next-todo",
        localTodo2.uid,
        "--at",
        "2026-08-03T00:00:00Z",
        "--source",
        "agent",
        "--json",
      ]),
    ) as { id: number; uid: string };
    const remoteSnap = JSON.parse(
      await runRemote([
        "status",
        "add",
        "--project",
        "demo",
        "--status",
        "active",
        "--summary",
        "Pinned work",
        "--progress",
        "In progress",
        "--blocker",
        "None",
        "--decision",
        "Use HTTP MCP",
        "--tag",
        "remote",
        "--next-todo",
        addedTodo.remote.uid,
        "--next-todo",
        remoteTodo2.uid,
        "--at",
        "2026-08-03T00:00:00Z",
        "--source",
        "agent",
        "--json",
      ]),
    ) as { id: number; uid: string };
    assert.deepEqual(normalizeDynamic(remoteSnap), normalizeDynamic(localSnap));

    // todo-update with --clear-*
    const localUpd = JSON.parse(
      await runLocal([
        "todo-update",
        "--uid",
        addedTodo.local.uid,
        "--title",
        "Ship CLI remote v1",
        "--clear-content",
        "--clear-start-at",
        "--clear-due-at",
        "--json",
      ]),
    );
    const remoteUpd = JSON.parse(
      await runRemote([
        "todo-update",
        "--uid",
        addedTodo.remote.uid,
        "--title",
        "Ship CLI remote v1",
        "--clear-content",
        "--clear-start-at",
        "--clear-due-at",
        "--json",
      ]),
    );
    assert.deepEqual(normalizeDynamic(remoteUpd), normalizeDynamic(localUpd));

    // Close todos + replace-next + completes
    const localSnap2 = JSON.parse(
      await runLocal([
        "add",
        "--project",
        "demo",
        "--status",
        "active",
        "--summary",
        "Closed old todos",
        "--done-todo",
        addedTodo.local.uid,
        "--cancel-todo",
        localTodo2.uid,
        "--replace-next",
        "--next",
        "Follow-up task",
        "--completes",
        localSnap.uid,
        "--at",
        "2026-08-04T00:00:00Z",
        "--json",
      ]),
    ) as { uid: string };
    const remoteSnap2 = JSON.parse(
      await runRemote([
        "add",
        "--project",
        "demo",
        "--status",
        "active",
        "--summary",
        "Closed old todos",
        "--done-todo",
        addedTodo.remote.uid,
        "--cancel-todo",
        remoteTodo2.uid,
        "--replace-next",
        "--next",
        "Follow-up task",
        "--completes",
        remoteSnap.uid,
        "--at",
        "2026-08-04T00:00:00Z",
        "--json",
      ]),
    ) as { uid: string };
    assert.deepEqual(
      normalizeDynamic(remoteSnap2),
      normalizeDynamic(localSnap2),
    );

    // 4. complete & revoke-completion parity + validation
    await assert.rejects(
      () =>
        runRemote([
          "revoke-completion",
          "--entry",
          remoteSnap.uid,
          "--by",
          remoteSnap2.uid,
        ]),
      /--reason is required/,
    );
    const localRevoke = JSON.parse(
      await runLocal([
        "revoke-completion",
        "--entry",
        localSnap.uid,
        "--by",
        localSnap2.uid,
        "--reason",
        "Still pending",
        "--json",
      ]),
    );
    const remoteRevoke = JSON.parse(
      await runRemote([
        "revoke-completion",
        "--entry",
        remoteSnap.uid,
        "--by",
        remoteSnap2.uid,
        "--reason",
        "Still pending",
        "--json",
      ]),
    );
    assert.deepEqual(
      normalizeDynamic(remoteRevoke),
      normalizeDynamic(localRevoke),
    );

    const localComplete = JSON.parse(
      await runLocal([
        "complete",
        "--entry",
        localSnap.uid,
        "--by",
        localSnap2.uid,
        "--reason",
        "Verified",
        "--json",
      ]),
    );
    const remoteComplete = JSON.parse(
      await runRemote([
        "complete",
        "--entry",
        remoteSnap.uid,
        "--by",
        remoteSnap2.uid,
        "--reason",
        "Verified",
        "--json",
      ]),
    );
    assert.deepEqual(
      normalizeDynamic(remoteComplete),
      normalizeDynamic(localComplete),
    );

    // 5. Read parity: current, next (with legacy-step), todos (with status & invalid status), history (with since/until/limit/offset), at (hit + miss), projects.
    await assertParityJson(["current", "--json"]);
    await assertParityText(["current"]);
    await assertParityJson(["next", "--json"]);
    await assertParityText(["next"]);
    await assertParityJson([
      "todos",
      "--project",
      "demo",
      "--status",
      "open",
      "--json",
    ]);
    await assertParityText(["todos", "--project", "demo"]);
    await assert.rejects(
      () => runRemote(["todos", "--status", "invalid"]),
      /--status must be open, completed, or cancelled/,
    );
    await assertParityJson([
      "history",
      "--project",
      "demo",
      "--since",
      "2026-08-02T00:00:00Z",
      "--until",
      "2026-08-05T00:00:00Z",
      "--limit",
      "10",
      "--offset",
      "0",
      "--json",
    ]);
    await assertParityText(["history", "--project", "demo"]);
    await assertParityJson([
      "at",
      "--project",
      "demo",
      "--at",
      "2026-08-03T00:00:00Z",
      "--json",
    ]);
    await assertParityJson([
      "at",
      "--project",
      "demo",
      "--at",
      "2025-01-01T00:00:00Z",
      "--json",
    ]);
    await assertParityJson(["projects", "--json"]);
    await assertParityText(["projects"]);

    // 6. todo-convert parity (--entry + --index, and --all)
    await assertParityJson([
      "todo-convert",
      "--entry",
      "11111111-1111-4111-8111-111111111111",
      "--index",
      "0",
      "--json",
    ]);
    await assertParityText(["todo-convert", "--all"]);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("callRemoteMcpTool protocol boundaries, early session cleanup, fault injection, timeouts, and zero-leak diagnostics", async () => {
  const secretToken = "SentinelSecretToken_0123456789abcdef";

  // Helper mock fetch for unit-level protocol and fault injection tests.
  const makeJsonResponse = (
    body: unknown,
    status = 200,
    headers: Record<string, string> = {},
  ) =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });

  // 1. Initialize captures Mcp-Session-Id BEFORE body failure and sends DELETE with Authorization.
  for (const initFailure of [
    "oversized",
    "invalid-json",
    "bad-version",
    "missing-session",
  ] as const) {
    const deletes: Array<{ sid: string | null; auth: string | null }> = [];
    const fetchMock: typeof fetch = async (_input, init) => {
      if (init?.method === "DELETE") {
        const h = init.headers as Record<string, string>;
        deletes.push({
          sid: h["Mcp-Session-Id"] ?? null,
          auth: h.Authorization ?? null,
        });
        return new Response(initFailure === "oversized" ? "closed" : null, {
          status: initFailure === "oversized" ? 200 : 204,
        });
      }
      if (initFailure === "oversized") {
        return makeJsonResponse("x".repeat(200), 200, {
          "mcp-session-id": "sid-early-1",
        });
      }
      if (initFailure === "invalid-json") {
        return makeJsonResponse("{bad", 200, {
          "mcp-session-id": "sid-early-2",
        });
      }
      if (initFailure === "bad-version") {
        return makeJsonResponse(
          {
            jsonrpc: "2.0",
            id: 1,
            result: { protocolVersion: "2024-11-05" },
          },
          200,
          { "mcp-session-id": "sid-early-3" },
        );
      }
      return makeJsonResponse({
        jsonrpc: "2.0",
        id: 1,
        result: { protocolVersion: "2025-11-25" },
      });
    };

    await assert.rejects(() =>
      callRemoteMcpTool({
        url: "http://127.0.0.1:3100/mcp",
        toolName: "get_current",
        token: secretToken,
        maxResponseBytes: initFailure === "oversized" ? 50 : 1024,
        fetchImpl: fetchMock,
      }),
    );
    if (initFailure === "missing-session") {
      assert.equal(deletes.length, 0);
    } else {
      assert.equal(deletes.length, 1, `expected DELETE for ${initFailure}`);
      assert.equal(deletes[0].auth, `Bearer ${secretToken}`);
      assert.ok(deletes[0].sid?.startsWith("sid-early-"));
    }
  }

  // 2. Initialize HTTP 403, HTTP 500, transport failure, and DELETE cleanup error swallowing.
  for (const [status, pattern] of [
    [403, /authentication failed \(HTTP 403\)/],
    [500, /initialize failed \(HTTP 500\)/],
  ] as const) {
    await assert.rejects(
      () =>
        callRemoteMcpTool({
          url: "http://127.0.0.1:3100/mcp",
          toolName: "get_current",
          token: null,
          fetchImpl: async () => new Response("err", { status }),
        }),
      pattern,
    );
  }
  await assert.rejects(
    () =>
      callRemoteMcpTool({
        url: "http://127.0.0.1:3100/mcp",
        toolName: "get_current",
        token: null,
        fetchImpl: async () => {
          throw Object.assign(new Error("fail"), { code: "ECONNREFUSED" });
        },
      }),
    /ECONNREFUSED/,
  );

  // 3. notifications/initialized non-202, 202 non-empty body, and transport error + DELETE error swallowed.
  const makeAfterInitFetch = (
    onNotif: () => Promise<Response>,
    onCall?: () => Promise<Response>,
    failDelete = false,
  ): typeof fetch => {
    let step = 0;
    return async (_input, init) => {
      if (init?.method === "DELETE") {
        if (failDelete) throw new Error("delete-failed");
        return new Response(null, { status: 204 });
      }
      step += 1;
      if (step === 1) {
        return makeJsonResponse(
          {
            jsonrpc: "2.0",
            id: 1,
            result: { protocolVersion: "2025-11-25" },
          },
          200,
          { "mcp-session-id": "sid-ok" },
        );
      }
      if (step === 2) return onNotif();
      return onCall!();
    };
  };

  await assert.rejects(
    () =>
      callRemoteMcpTool({
        url: "http://127.0.0.1:3100/mcp",
        toolName: "get_current",
        token: null,
        fetchImpl: makeAfterInitFetch(
          async () => new Response("", { status: 500 }),
          undefined,
          true,
        ),
      }),
    /notifications\/initialized failed \(HTTP 500\)/,
  );
  await assert.rejects(
    () =>
      callRemoteMcpTool({
        url: "http://127.0.0.1:3100/mcp",
        toolName: "get_current",
        token: null,
        fetchImpl: makeAfterInitFetch(
          async () => new Response("unexpected body", { status: 202 }),
        ),
      }),
    /HTTP 202 response must have an empty body/,
  );
  await assert.rejects(
    () =>
      callRemoteMcpTool({
        url: "http://127.0.0.1:3100/mcp",
        toolName: "get_current",
        token: null,
        fetchImpl: makeAfterInitFetch(
          async () => new Response("\ufeff", { status: 202 }),
        ),
      }),
    /HTTP 202 response must have an empty body/,
  );

  // 4. tools/call pre-commit rejections vs uncertain-write failures (never retried!) + zero-leak error boundaries.
  const okNotif = async () => new Response(null, { status: 202 });

  // Pre-commit rejections must NOT include uncertain write notice.
  for (const [resp, pattern] of [
    [
      new Response(secretToken, { status: 401 }),
      /authentication failed \(HTTP 401\)/,
    ],
    [
      new Response(secretToken, { status: 413 }),
      /128 KiB body limit \(HTTP 413\)/,
    ],
    [
      new Response(secretToken, { status: 400 }),
      /request rejected \(HTTP 400\)/,
    ],
    [
      new Response(secretToken, { status: 404 }),
      /request rejected \(HTTP 404\)/,
    ],
    [
      makeJsonResponse({
        jsonrpc: "2.0",
        id: 2,
        error: { code: -32602, message: `secret ${secretToken}` },
      }),
      /Remote MCP invalid parameters \(-32602\)/,
    ],
  ] as const) {
    let callCount = 0;
    let err: unknown;
    try {
      await callRemoteMcpTool({
        url: "http://127.0.0.1:3100/mcp",
        toolName: "add_status",
        token: secretToken,
        mutating: true,
        fetchImpl: makeAfterInitFetch(okNotif, async () => {
          callCount += 1;
          return resp;
        }),
      });
    } catch (caught) {
      err = caught;
    }
    assert.equal(callCount, 1);
    assert.ok(err instanceof Error);
    assert.match(err.message, pattern);
    assert.equal(err.message.includes("Write outcome is uncertain"), false);
    assert.equal(err.message.includes(secretToken), false);
  }

  // Post-dispatch uncertain write failures MUST include uncertain write notice, never retry, never leak token.
  const uncertainCases: Array<[() => Promise<Response>, RegExp]> = [
    [
      async () =>
        makeJsonResponse({
          jsonrpc: "2.0",
          id: 2,
          result: { isError: "true", content: [{ type: "text", text: "{}" }] },
        }),
      /invalid tool result/,
    ],
    [async () => new Response(secretToken, { status: 502 }), /HTTP 502/],
    [async () => makeJsonResponse(`{bad ${secretToken}`), /invalid JSON/],
    [
      async () => makeJsonResponse({ jsonrpc: "2.0", id: 99, result: {} }),
      /invalid JSON-RPC response/,
    ],
    [
      async () =>
        makeJsonResponse({
          jsonrpc: "2.0",
          id: 2,
          error: { code: -32603, message: `leak ${secretToken}` },
        }),
      /Remote MCP internal error \(-32603\)/,
    ],
    [
      async () =>
        makeJsonResponse({
          jsonrpc: "2.0",
          id: 2,
          error: { code: -32099, message: `leak ${secretToken}` },
        }),
      /Remote MCP error \(-32099\)/,
    ],
    [
      async () =>
        makeJsonResponse({ jsonrpc: "2.0", id: 2, result: { content: [] } }),
      /invalid tool result/,
    ],
    [
      async () =>
        makeJsonResponse({
          jsonrpc: "2.0",
          id: 2,
          result: { content: [{ type: "text", text: `{bad ${secretToken}` }] },
        }),
      /invalid tool payload JSON/,
    ],
    [
      async () => {
        throw Object.assign(new Error(`socket ${secretToken}`), {
          code: "ECONNRESET",
        });
      },
      /ECONNRESET/,
    ],
  ];
  for (const [onCall, pattern] of uncertainCases) {
    let callCount = 0;
    let err: unknown;
    try {
      await callRemoteMcpTool({
        url: "http://127.0.0.1:3100/mcp",
        toolName: "add_status",
        token: secretToken,
        mutating: true,
        fetchImpl: makeAfterInitFetch(okNotif, async () => {
          callCount += 1;
          return onCall();
        }),
      });
    } catch (caught) {
      err = caught;
    }
    assert.equal(callCount, 1);
    assert.ok(err instanceof Error);
    assert.match(err.message, pattern);
    assert.match(err.message, /Write outcome is uncertain/);
    assert.equal(err.message.includes(secretToken), false);
  }

  // Non-mutating error omits uncertain write notice & default without validateResult returns raw payload.
  const rawRes = await withEnv({ PMGR_MCP_TOKEN: secretToken }, () => {
    const mock = makeAfterInitFetch(okNotif, async () =>
      makeJsonResponse({
        jsonrpc: "2.0",
        id: 2,
        result: { content: [{ type: "text", text: "[]" }] },
      }),
    );
    return callRemoteMcpTool({
      url: "http://127.0.0.1:3100/mcp",
      toolName: "get_current",
      token: undefined,
      fetchImpl: (input, init) => {
        assert.equal(new Headers(init?.headers).has("Authorization"), false);
        return mock(input, init);
      },
    });
  });
  assert.deepEqual(rawRes, []);

  // 5. isError sanitization: control-char-split token is scrubbed, long message truncated to 500, blank falls back.
  const splitToken = `${secretToken.slice(0, 10)}\u0000\u0007${secretToken.slice(10)}`;
  for (const [rawText, check] of [
    [
      `${secretToken.slice(0, 10)}\t\u0085\u200b${secretToken.slice(10)} sid-ok`,
      (msg: string) => {
        assert.equal(msg, "<redacted> <redacted>");
      },
    ],
    [
      `invalid field:\n${splitToken}\tok`,
      (msg: string) => {
        assert.equal(msg.includes(secretToken), false);
        assert.match(msg, /<redacted>/);
        assert.equal(msg.includes("\n"), false);
      },
    ],
    [
      "x".repeat(600),
      (msg: string) => {
        assert.equal(msg.length, 500);
        assert.ok(msg.endsWith("..."));
      },
    ],
    [
      "\u0000 \t\n",
      (msg: string) => {
        assert.equal(msg, "Remote validation error");
      },
    ],
  ] as const) {
    let caught: unknown;
    try {
      await callRemoteMcpTool({
        url: "http://127.0.0.1:3100/mcp",
        toolName: "add_status",
        token: secretToken,
        mutating: true,
        fetchImpl: makeAfterInitFetch(okNotif, async () =>
          makeJsonResponse({
            jsonrpc: "2.0",
            id: 2,
            result: {
              content: [{ type: "text", text: rawText }],
              isError: true,
            },
          }),
        ),
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof ValidationError);
    check(caught.message);
  }

  // 6. Per-stage timeout test (slow tools/call triggers abort + uncertain write notice).
  await assert.rejects(
    () =>
      callRemoteMcpTool({
        url: "http://127.0.0.1:3100/mcp",
        toolName: "create_todo",
        token: null,
        mutating: true,
        requestTimeoutMs: 25,
        fetchImpl: makeAfterInitFetch(
          okNotif,
          () =>
            new Promise<Response>((_res, rej) => {
              setTimeout(() => rej(new Error("late")), 500);
            }),
        ),
      }),
    /Write outcome is uncertain/,
  );

  // Also cover real signal abort inside fetchImpl during timeout.
  await assert.rejects(
    () =>
      callRemoteMcpTool({
        url: "http://127.0.0.1:3100/mcp",
        toolName: "create_todo",
        token: null,
        mutating: true,
        requestTimeoutMs: 15,
        fetchImpl: (_url, init) =>
          new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener("abort", () => {
              const e = new Error("aborted");
              e.name = "AbortError";
              rej(e);
            });
          }),
      }),
    /AbortError/,
  );

  // 7. End-to-end field-level CLI response validation against a mock HTTP MCP server.
  let nextToolPayload: unknown = [];
  let dropAfterCommit = false;
  let commitCount = 0;
  const mockServer = createServer(
    (req: IncomingMessage, res: ServerResponse) => {
      if (req.method === "DELETE") {
        res.writeHead(204).end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id?: number;
          method: string;
        };
        if (body.method === "initialize") {
          res
            .writeHead(200, {
              "Content-Type": "application/json",
              "Mcp-Session-Id": "mock-sid",
              "MCP-Protocol-Version": "2025-11-25",
            })
            .end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: { protocolVersion: "2025-11-25" },
              }),
            );
          return;
        }
        if (body.method === "notifications/initialized") {
          res.writeHead(202).end();
          return;
        }
        commitCount += 1;
        if (dropAfterCommit) {
          req.socket.destroy();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [
                { type: "text", text: JSON.stringify(nextToolPayload) },
              ],
            },
          }),
        );
      });
    },
  );
  await new Promise<void>((resolveListen) =>
    mockServer.listen(0, "127.0.0.1", resolveListen),
  );
  const port = (mockServer.address() as { port: number }).port;
  const mockUrl = `http://127.0.0.1:${port}/mcp`;

  try {
    await withEnv(
      {
        PMGR_DB_PATH: undefined,
        PMGR_REMOTE_URL: mockUrl,
        PMGR_MCP_TOKEN: undefined,
        PMGR_CONFIG_PATH: undefined,
      },
      async () => {
        // Malformed domain payloads rejected cleanly (mutating ones include uncertain write notice).
        const badPayloads: Array<[string[], unknown, boolean]> = [
          [
            ["next", "--json"],
            [{ kind: "unknown", title: "x", pinned: true }],
            false,
          ],
          [
            ["next", "--json"],
            [
              {
                kind: "todo",
                uid: "u",
                title: "t",
                project: null,
                pinned: false,
                pinIndex: 1,
                entryUid: null,
                startAt: null,
                dueAt: null,
                content: null,
                createdAt: "2026-08-01T00:00:00Z",
              },
            ],
            false,
          ],
          [
            ["history", "--json"],
            [
              {
                id: 1,
                uid: "u",
                project: "p",
                status: "active",
                summary: "s",
                occurredAt: "2026-08-01T00:00:00Z",
              },
            ],
            false,
          ],
          [
            ["todo-add", "--title", "t", "--json"],
            {
              uid: "u",
              title: "t",
              status: "open",
              project: null,
              entryUid: null,
              startAt: null,
              dueAt: null,
              content: null,
              createdAt: "2026-08-01T00:00:00Z",
              completedAt: null,
            },
            true,
          ],
          [
            ["complete", "--entry", "1", "--by", "2", "--json"],
            {
              uid: "u",
              targetUid: "a",
              byUid: "b",
              previousUid: null,
              action: "complete",
              recordedAt: "2026-08-01T00:00:00Z",
              source: "human",
              reason: 42,
            },
            true,
          ],
          [["current", "--json"], [{}], false],
          [
            ["current", "--json"],
            [
              {
                id: 1,
                uid: "u1",
                project: "p",
                status: "active",
                effectiveStatus: "active",
                summary: "s",
                occurredAt: "2026-08-01T00:00:00Z",
                openWork: [{ kind: "unknown", title: "x", pinned: true }],
              },
            ],
            false,
          ],
          [
            ["next", "--json"],
            [
              {
                kind: "todo",
                uid: "u1",
                title: "x",
                pinned: true,
                // missing startAt/dueAt/content/etc.
              },
            ],
            false,
          ],
          [["next", "--json"], ["not-an-object"], false],
          [
            ["next", "--json"],
            [{ kind: "todo", title: "", pinned: true }],
            false,
          ],
          [["history", "--json"], null, false],
          [["history", "--json"], [null], false],
          [
            ["at", "--project", "p", "--at", "2026-08-01T00:00:00Z", "--json"],
            {},
            false,
          ],
          [["projects", "--json"], [null], false],
          [
            ["projects", "--json"],
            [
              {
                project: "p",
                displayName: "P",
                createdAt: "2026-08-01T00:00:00Z",
                latestStatus: {},
              },
            ],
            false,
          ],
          [["set-project", "--project", "p", "--json"], [], true],
          [["todo-add", "--title", "t", "--json"], {}, true],
          [["todo-add", "--title", "t", "--json"], null, true],
          [
            [
              "add",
              "--project",
              "p",
              "--status",
              "active",
              "--summary",
              "s",
              "--json",
            ],
            { entry: {} },
            true,
          ],
          [
            [
              "add",
              "--project",
              "p",
              "--status",
              "active",
              "--summary",
              "s",
              "--json",
            ],
            { entry: null, inserted: true },
            true,
          ],
          [
            ["complete", "--entry", "1", "--by", "2", "--json"],
            {
              uid: "u",
              targetEntryUid: "a",
              completedByEntryUid: "b",
              action: "complete",
            },
            true,
          ],
          [["complete", "--entry", "1", "--by", "2", "--json"], null, true],
        ];
        for (const [args, payload, expectUncertain] of badPayloads) {
          nextToolPayload = payload;
          let err: unknown;
          try {
            await execCli(args);
          } catch (caught) {
            err = caught;
          }
          assert.ok(
            err instanceof Error,
            `expected error for ${args.join(" ")}`,
          );
          assert.match(err.message, /unexpected payload structure/);
          assert.equal(
            err.message.includes("Write outcome is uncertain"),
            expectUncertain,
          );
        }

        // Fault injection: server commits mutating add then drops socket -> uncertain notice, no retry!
        commitCount = 0;
        dropAfterCommit = true;
        let dropErr: unknown;
        try {
          await execCli([
            "add",
            "--project",
            "p",
            "--status",
            "active",
            "--summary",
            "dropped",
            "--json",
          ]);
        } catch (caught) {
          dropErr = caught;
        }
        assert.equal(commitCount, 1);
        assert.ok(dropErr instanceof Error);
        assert.match(dropErr.message, /Write outcome is uncertain/);
      },
    );
  } finally {
    await new Promise<void>((resolveClose) =>
      mockServer.close(() => resolveClose()),
    );
  }
});
