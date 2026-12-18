import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import {
  addStatus,
  createTodo,
  CURRENT_SCHEMA_VERSION,
  currentWithOpenWork,
  getEntry,
  history,
  importStatuses,
  listProjects,
  listTodos,
  openLedger,
  openWork,
  run,
  setProjectMetadata,
  ValidationError,
} from "../src/index.js";

function execute(args: string[]): string {
  let out = "";
  run(args, (chunk) => {
    out += chunk;
  });
  return out;
}

test("read-only CLI commands fail cleanly on missing DB without creating files or directories", () => {
  const dir = mkdtempSync(join(tmpdir(), "pmgr-ro-missing-"));
  const missingDir = join(dir, "never-created");
  const missingFile = join(missingDir, "ledger.sqlite");
  const previous = process.env.PMGR_DB_PATH;
  process.env.PMGR_DB_PATH = missingFile;
  try {
    const readCommands: string[][] = [
      ["next", "--json"],
      ["current", "--json"],
      ["todos", "--json"],
      ["projects", "--json"],
      ["list", "--json"],
      ["history", "--json"],
      ["at", "--project", "demo", "--at", "2026-08-03T12:00:00Z", "--json"],
      ["export"],
    ];
    for (const args of readCommands) {
      assert.throws(
        () => execute(args),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /Ledger database not found/);
          assert.ok(err.message.includes(missingFile));
          assert.match(err.message, /PMGR_DB_PATH/);
          return true;
        },
      );
    }
    assert.equal(existsSync(missingDir), false);
    assert.equal(existsSync(missingFile), false);

    // Blank explicit path and blank PMGR_DB_PATH are rejected.
    assert.throws(() => openLedger("   "), ValidationError);
    process.env.PMGR_DB_PATH = "   ";
    assert.throws(() => openLedger(), ValidationError);
  } finally {
    if (previous === undefined) delete process.env.PMGR_DB_PATH;
    else process.env.PMGR_DB_PATH = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("read-only CLI commands succeed inside a read-only directory with a read-only SQLite file", () => {
  const dir = mkdtempSync(join(tmpdir(), "pmgr-ro-perms-"));
  const dbDir = join(dir, "locked");
  const dbPath = join(dbDir, "ledger.sqlite");
  const previous = process.env.PMGR_DB_PATH;
  process.env.PMGR_DB_PATH = dbPath;
  try {
    const db = openLedger(dbPath);
    setProjectMetadata(db, {
      project: "alpha",
      description: "Read-only test project",
    });
    const { entry } = addStatus(db, {
      project: "alpha",
      status: "active",
      summary: "Seeded snapshot",
      nextSteps: ["Verify read-only query"],
      occurredAt: "2026-08-03T10:00:00Z",
    });
    db.close();

    chmodSync(dbPath, 0o444);
    chmodSync(dbDir, 0o555);

    const openItems = JSON.parse(execute(["next", "--json"])) as {
      title: string;
    }[];
    assert.equal(openItems.length, 1);
    assert.equal(openItems[0].title, "Verify read-only query");

    const cur = JSON.parse(execute(["current", "--json"])) as {
      project: string;
      openWork: unknown[];
    }[];
    assert.equal(cur.length, 1);
    assert.equal(cur[0].openWork.length, 1);

    assert.equal(
      (JSON.parse(execute(["todos", "--json"])) as unknown[]).length,
      1,
    );
    assert.equal(
      (JSON.parse(execute(["projects", "--json"])) as unknown[]).length,
      1,
    );
    assert.equal(
      (JSON.parse(execute(["list", "--query", "alpha", "--json"])) as unknown[])
        .length,
      1,
    );
    assert.equal(
      (
        JSON.parse(
          execute(["history", "--project", "alpha", "--json"]),
        ) as unknown[]
      ).length,
      1,
    );
    const snapshot = JSON.parse(
      execute([
        "at",
        "--project",
        "alpha",
        "--at",
        "2026-08-03T12:00:00Z",
        "--json",
      ]),
    ) as { uid: string };
    assert.equal(snapshot.uid, entry.uid);
    const exported = JSON.parse(execute(["export"])) as { version: number };
    assert.equal(exported.version, 5);
  } finally {
    chmodSync(dbDir, 0o755);
    chmodSync(dbPath, 0o644);
    if (previous === undefined) delete process.env.PMGR_DB_PATH;
    else process.env.PMGR_DB_PATH = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("openLedger validates file type, 0-byte files, permissions, schema gaps, corrupted tables, and future versions", () => {
  const dir = mkdtempSync(join(tmpdir(), "pmgr-schema-guards-"));
  const noAccessDir = join(dir, "no-access");
  try {
    // Non-file (directory)
    assert.throws(
      () => openLedger(dir, { readonly: true }),
      /not a regular file/,
    );

    // 0-byte file
    const emptyFile = join(dir, "empty.sqlite");
    writeFileSync(emptyFile, "");
    assert.throws(
      () => openLedger(emptyFile, { readonly: true }),
      /empty \(0 bytes\)/,
    );
    assert.throws(
      () => openLedger(emptyFile, { mustExist: true, allowMigrate: false }),
      /empty \(0 bytes\)/,
    );
    assert.throws(() => openLedger(emptyFile), /empty \(0 bytes\)/);

    // Non-ENOENT stat error (EACCES)
    const hiddenFile = join(noAccessDir, "ledger.sqlite");
    const created = openLedger(hiddenFile);
    created.close();
    chmodSync(noAccessDir, 0o000);
    assert.throws(
      () => openLedger(hiddenFile, { readonly: true }),
      (err: unknown) =>
        err instanceof Error &&
        (err as NodeJS.ErrnoException).code === "EACCES",
    );
    chmodSync(noAccessDir, 0o755);

    // Valid SQLite DB missing schema_migrations
    const nonLedger = join(dir, "other.sqlite");
    const rawNonLedger = new Database(nonLedger);
    rawNonLedger.exec("CREATE TABLE foo (id INTEGER PRIMARY KEY);");
    rawNonLedger.close();
    assert.throws(
      () => openLedger(nonLedger, { readonly: true }),
      /missing schema_migrations/,
    );
    assert.throws(
      () => openLedger(nonLedger, { mustExist: true, allowMigrate: true }),
      /missing schema_migrations/,
    );
    assert.throws(() => openLedger(nonLedger), /missing schema_migrations/);
    const previous = process.env.PMGR_DB_PATH;
    process.env.PMGR_DB_PATH = nonLedger;
    try {
      assert.throws(
        () => execute(["mcp", "--init"]),
        /missing schema_migrations/,
      );
    } finally {
      if (previous === undefined) delete process.env.PMGR_DB_PATH;
      else process.env.PMGR_DB_PATH = previous;
    }
    const untouched = new Database(nonLedger, { readonly: true });
    try {
      assert.deepEqual(
        untouched
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all(),
        [{ name: "foo" }],
      );
    } finally {
      untouched.close();
    }

    // Schema version gap (e.g. [1, 3, 6])
    const gapped = join(dir, "gapped.sqlite");
    const rawGap = new Database(gapped);
    rawGap.exec(
      "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY); INSERT INTO schema_migrations VALUES (1),(3);",
    );
    rawGap.close();
    assert.throws(
      () => openLedger(gapped, { readonly: true }),
      /incomplete schema_migrations \(missing version 2\)/,
    );

    // Invalid (< 1) and duplicate schema_migrations versions
    const invalidVer = join(dir, "invalid-ver.sqlite");
    const rawInvalidVer = new Database(invalidVer);
    rawInvalidVer.exec(
      "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY); INSERT INTO schema_migrations VALUES (0);",
    );
    rawInvalidVer.close();
    assert.throws(
      () => openLedger(invalidVer, { readonly: true }),
      /invalid schema_migrations versions/,
    );

    const dupVer = join(dir, "dup-ver.sqlite");
    const rawDupVer = new Database(dupVer);
    rawDupVer.exec(
      "CREATE TABLE schema_migrations (version INTEGER); INSERT INTO schema_migrations VALUES (1),(1);",
    );
    rawDupVer.close();
    assert.throws(
      () => openLedger(dupVer, { readonly: true }),
      /duplicate schema_migrations versions/,
    );

    // Corrupted v6 DB missing required core table (todos dropped)
    const corrupted = join(dir, "corrupted.sqlite");
    const okDb = openLedger(corrupted);
    okDb.exec("DROP TABLE todos;");
    okDb.close();
    assert.throws(
      () => openLedger(corrupted, { readonly: true }),
      /missing required tables: todos/,
    );
    assert.throws(
      () => openLedger(corrupted, { mustExist: true, allowMigrate: false }),
      /missing required tables: todos/,
    );

    // Future schema version (> 6) rejected on readonly, mustExist, and writable open
    const future = join(dir, "future.sqlite");
    const futureDb = openLedger(future);
    futureDb
      .prepare("INSERT INTO schema_migrations(version) VALUES (?)")
      .run(CURRENT_SCHEMA_VERSION + 1);
    futureDb.close();
    assert.throws(
      () => openLedger(future, { readonly: true }),
      /newer schema version 7/,
    );
    assert.throws(
      () => openLedger(future, { mustExist: true, allowMigrate: true }),
      /newer schema version 7/,
    );
    assert.throws(() => openLedger(future), /newer schema version 7/);
  } finally {
    chmodSync(noAccessDir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pmgr migrate upgrades legacy v1 and v5 ledgers without inserting business data", () => {
  const dir = mkdtempSync(join(tmpdir(), "pmgr-migrate-"));
  const previous = process.env.PMGR_DB_PATH;
  try {
    // 1. Early legitimate v1 schema (only projects + status_entries; no completion_events or todos yet)
    const v1Path = join(dir, "v1.sqlite");
    const rawV1 = new Database(v1Path);
    rawV1.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY);
      CREATE TABLE projects (id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE status_entries (
        id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id),
        status TEXT NOT NULL, summary TEXT NOT NULL, progress TEXT,
        blockers_json TEXT NOT NULL DEFAULT '[]', next_steps_json TEXT NOT NULL DEFAULT '[]',
        decisions_json TEXT NOT NULL DEFAULT '[]', tags_json TEXT NOT NULL DEFAULT '[]',
        occurred_at TEXT NOT NULL, recorded_at TEXT NOT NULL, source TEXT NOT NULL, external_ref TEXT UNIQUE
      );
      INSERT INTO schema_migrations(version) VALUES (1);
    `);
    rawV1.close();

    process.env.PMGR_DB_PATH = v1Path;
    assert.throws(
      () => execute(["current", "--json"]),
      /schema version 1 \(expected 6\); run "pmgr migrate"/,
    );
    assert.throws(
      () => openLedger(v1Path, { mustExist: true, allowMigrate: false }),
      /schema version 1 \(expected 6\)/,
    );
    const migratedV1 = JSON.parse(execute(["migrate", "--json"])) as {
      dbPath: string;
      schemaVersion: number;
    };
    assert.equal(migratedV1.dbPath, v1Path);
    assert.equal(migratedV1.schemaVersion, CURRENT_SCHEMA_VERSION);
    assert.deepEqual(JSON.parse(execute(["projects", "--json"])), []);
    assert.match(execute(["migrate"]), /schema version 6/);

    // 2. Existing v5 fixture (schema-v5.sql)
    const v5Path = join(dir, "v5.sqlite");
    const v5Sql = readFileSync(
      new URL("./fixtures/schema-v5.sql", import.meta.url),
      "utf8",
    );
    const rawV5 = new Database(v5Path);
    rawV5.exec(v5Sql);
    rawV5.close();

    process.env.PMGR_DB_PATH = v5Path;
    assert.throws(
      () => execute(["next", "--json"]),
      /schema version 5 \(expected 6\); run "pmgr migrate"/,
    );
    const migratedV5 = JSON.parse(execute(["migrate", "--json"])) as {
      schemaVersion: number;
    };
    assert.equal(migratedV5.schemaVersion, 6);
    assert.deepEqual(JSON.parse(execute(["next", "--json"])), []);

    // A failure partway through migration 6 must undo its earlier ALTER.
    const invalidV5Path = join(dir, "invalid-v5.sqlite");
    const invalidV5 = new Database(invalidV5Path);
    invalidV5.exec(v5Sql);
    invalidV5.exec("ALTER TABLE todos ADD COLUMN due_at TEXT");
    invalidV5.close();
    process.env.PMGR_DB_PATH = invalidV5Path;
    assert.throws(() => execute(["migrate"]), /duplicate column name/);
    const rolledBack = new Database(invalidV5Path, { readonly: true });
    try {
      assert.deepEqual(
        rolledBack
          .prepare("SELECT version FROM schema_migrations ORDER BY version")
          .pluck()
          .all(),
        [1, 2, 3, 4, 5],
      );
      assert.equal(
        rolledBack
          .prepare(
            "SELECT name FROM pragma_table_info('todos') WHERE name = 'start_at'",
          )
          .get(),
        undefined,
      );
    } finally {
      rolledBack.close();
    }

    // 3. pmgr migrate fails when DB is missing
    process.env.PMGR_DB_PATH = join(dir, "absent.sqlite");
    assert.throws(() => execute(["migrate"]), /Ledger database not found/);
  } finally {
    if (previous === undefined) delete process.env.PMGR_DB_PATH;
    else process.env.PMGR_DB_PATH = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cross-process concurrency keeps composite reads consistent and handles write-lock timeout & recovery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pmgr-concurrent-"));
  const dbPath = join(dir, "shared.sqlite");
  try {
    const setup = openLedger(dbPath);
    setProjectMetadata(setup, { project: "alpha", description: "initial" });
    const seed = addStatus(setup, {
      project: "alpha",
      status: "active",
      summary: "Seed",
      nextSteps: ["Initial step"],
    }).entry;
    setup.close();

    let child: ReturnType<typeof spawn> | undefined;
    let locker: ReturnType<typeof spawn> | undefined;
    try {
      // Part 1: Deterministic concurrent writes from child process while parent reads & writes
      const workerCode = `
      import { openLedger, setProjectMetadata, addStatus, createTodo } from "./src/index.ts";
      const dbPath = process.argv[1];
      const db = openLedger(dbPath);
      process.send("ready");
      for (let i = 0; i < 15; i += 1) {
        const proj = "proj-" + i;
        setProjectMetadata(db, { project: proj, description: "desc-" + i });
        addStatus(db, {
          project: proj,
          status: "active",
          summary: "update-" + i,
          nextSteps: ["step-" + i],
        });
        createTodo(db, { project: proj, title: "extra-" + i });
      }
      db.close();
      process.send("done");
    `;
      child = spawn(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "-e", workerCode, dbPath],
        {
          cwd: process.cwd(),
          stdio: ["ignore", "pipe", "pipe", "ipc"],
        },
      );
      const childStderr: string[] = [];
      child.stderr?.on("data", (chunk: Buffer) => {
        childStderr.push(chunk.toString("utf8"));
      });
      await new Promise<void>((resolve, reject) => {
        child!.once("message", (msg) => {
          if (msg === "ready") resolve();
        });
        child!.once("exit", (code) => {
          reject(
            new Error(`worker exited early (${code}): ${childStderr.join("")}`),
          );
        });
        child!.once("error", reject);
      });

      const reader = openLedger(dbPath, { readonly: true });
      let childDone = false;
      const childExited = new Promise<void>((resolve, reject) => {
        child!.on("message", (msg) => {
          if (msg === "done") childDone = true;
        });
        child!.once("exit", (code) => {
          childDone = true;
          if (code === 0) resolve();
          else
            reject(
              new Error(
                `worker exited with code ${code}: ${childStderr.join("")}`,
              ),
            );
        });
      });

      while (!childDone) {
        const cur = currentWithOpenWork(reader);
        for (const entry of cur) {
          assert.ok(Array.isArray(entry.openWork));
        }
        openWork(reader);
        listProjects(reader);
        listTodos(reader, "alpha", { status: "open" });
        history(reader, "alpha", { limit: 10 });
        assert.ok(getEntry(reader, seed.uid));
        await new Promise((resolve) => setImmediate(resolve));
      }
      await childExited;
      reader.close();

      const verify = openLedger(dbPath, { readonly: true });
      assert.equal(listProjects(verify).length, 16);
      verify.close();

      // Part 2: Explicit write-lock contention -> SQLITE_BUSY under short timeout -> clean recovery after release
      const shortWriter = openLedger(dbPath, { timeout: 50 });
      const lockerCode = `
      import Database from "better-sqlite3";
      const db = new Database(process.argv[1]);
      db.exec("BEGIN IMMEDIATE");
      process.send("locked");
      process.on("message", (msg) => {
        if (msg === "release") {
          db.exec("ROLLBACK");
          db.close();
          process.send("released");
          process.exit(0);
        }
      });
    `;
      try {
        locker = spawn(
          process.execPath,
          ["--input-type=module", "-e", lockerCode, dbPath],
          {
            cwd: process.cwd(),
            stdio: ["ignore", "pipe", "pipe", "ipc"],
          },
        );
        await new Promise<void>((resolve, reject) => {
          locker!.once("message", (msg) => {
            if (msg === "locked") resolve();
          });
          locker!.once("error", reject);
        });

        assert.throws(
          () => setProjectMetadata(shortWriter, { project: "blocked-meta" }),
          /database is locked/,
        );
        assert.throws(
          () => createTodo(shortWriter, { project: "alpha", title: "blocked" }),
          /database is locked/,
        );
        assert.throws(
          () =>
            importStatuses(shortWriter, [
              { project: "blocked-import", status: "active", summary: "x" },
            ]),
          /database is locked/,
        );

        // Release lock and confirm clean recovery with zero partial writes.
        const released = new Promise<void>((resolve) => {
          locker!.once("message", (msg) => {
            if (msg === "released") resolve();
          });
        });
        locker.send("release");
        await released;

        assert.equal(
          listProjects(shortWriter).some((p) => p.project === "blocked-meta"),
          false,
        );
        const recovered = setProjectMetadata(shortWriter, {
          project: "recovered",
          description: "after lock release",
        });
        assert.equal(recovered.project, "recovered");
      } finally {
        shortWriter.close();
      }
    } finally {
      child?.kill();
      locker?.kill();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
