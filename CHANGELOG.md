# Changelog

## 0.7.0 - 2026-12-21

### Added

- Add native remote CLI mode (`~/.config/project-mgr/config.env`, `PMGR_CONFIG_PATH`, and `PMGR_REMOTE_URL`) and exported `callRemoteMcpTool` helper so all 13 standard `pmgr` CLI commands (`current`, `history`, `next`, `todos`, `projects`, `list`, `at`, `set-project`, `add`, `todo-add`, `todo-update`, `todo-convert`, `complete`, `revoke-completion`) can talk directly to a remote `pmgr mcp --http` server without per-client MCP registration:
  - Enforces non-blocking bounded (`<= 64 KiB`) strict `.env` config parsing with zero-leak diagnostics, fail-closed `PMGR_DB_PATH`/`PMGR_REMOTE_URL` conflict checks, strict bidirectional same-source URL/token binding, and absolute `PMGR_DB_PATH` validation in `config.env`.
  - Performs full MCP Streamable HTTP handshake (`initialize` + empty-body HTTP `202` `notifications/initialized` + `tools/call`), captures `Mcp-Session-Id` before body validation for best-effort `DELETE` cleanup in `finally`, validates required domain fields per command, never auto-retries dispatched writes, and distinguishes pre-commit rejections from uncertain write outcomes.
  - Fails closed on host-local commands (`import`, `export`, `migrate`, `serve`) and non-atomic `add --description`/`--notes` in remote mode, while keeping `pmgr --help`, `pmgr --version`, and `pmgr mcp` isolated from `config.env`.
- Allow `databasePath(path?)` to accept an optional explicit path so `pmgr migrate` reports the actual resolved SQLite path when configured via `config.env`.

### Changed

- Update `skills/project-mgr/SKILL.md`, `skills/project-mgr/agents/openai.yaml`, `README.md`, `README_CN.md`, `docs/architecture.md`, `package.json`, and CLI `help()` to:
  - Accurately describe `project-mgr` as a local-first project status ledger combining an append-only status timeline with mutable project metadata and Todos (clarifying live `history.nextTodos` resolution vs. raw `at` snapshots).
  - Make the `pmgr` CLI primary for shell-capable agents (local or remote via one config file), reserve MCP mode for clients without shell access, refine the `npx` policy to prohibit unauthorized downloads/silent version switching while allowing explicit user-authorized one-off runs with exact-binary `--help` checks, and add a new-local-ledger bootstrap rule in `SKILL.md`.
  - Restructure `README.md` and `README_CN.md` for external first-time users: document `0.7.0+` native CLI remote/config requirements versus legacy `<= 0.6.0` builds, replace the broken initial `pmgr current` example with an isolated `mktemp -d` write-first demo and explicit real-ledger initialization (checking `PMGR_CONFIG_PATH`), switch user examples from `pnpm start` to `pmgr`, present a unified Todo model (`add --next` / `todo-add` / `add --next-todo`), and clarify `pmgr export` scope vs. consistent SQLite `.backup` full backups (`sqlite3 -readonly`).

## 0.6.0 - 2026-12-20

### Added

- Add Streamable HTTP MCP server (`pmgr mcp --http [--host <addr>] [--port <n>] [--init] [--json]`, `startMcpHttpServer`) and built-in zero-dependency stdio-to-HTTP remote bridge (`pmgr mcp --remote <url>`, `runMcpRemote`) on top of the transport-agnostic `src/mcp.ts` core:
  - Exposes `POST /mcp`, `DELETE /mcp`, `GET /mcp` (`405`), and lightweight `GET /health` liveness (`SELECT 1`), negotiating `2025-11-25`, `2025-06-18`, and `2025-03-26` (excluding `2024-11-05`).
  - Enforces mandatory >= 32-char printable ASCII `PMGR_MCP_TOKEN` Bearer authentication (constant-time SHA-256 comparison) and non-`:memory:` DB on non-loopback bindings, browser `Origin` rejection (`403`), loopback `Host` validation, duplicate critical header rejection, bounded LRU/TTL session store, `128 KiB` request cap, and bounded graceful shutdown.
  - `pmgr mcp --remote <url>` operates without opening any local SQLite database, disables HTTP redirects, enforces chunk-level stdin backpressure and configurable `16 MiB` response caps (`PMGR_MCP_MAX_RESPONSE_BYTES`), validates JSON-RPC 2.0 envelopes and batch ID reconciliation strictly (including empty/invalid-element and `notifications/initialized` batches), recovers atomically once from server-confirmed `404` session expiry or failed initial `notifications/initialized`, logs sanitized transport error codes (`code`/`syscall`/`name`) to `stderr` without exposing secrets, and drains queued messages on normal EOF while aborting unstarted work on signals/abnormal closes.
- Update `skills/project-mgr/SKILL.md`, `README.md`, and `README_CN.md` with MCP-first agent guidance (CLI-to-MCP tool mapping) and Streamable HTTP / remote bridge documentation.
- Add local stdio MCP server (`pmgr mcp [--stdio] [--init]`, `src/mcp.ts`) with zero new runtime dependencies, exposing 14 domain-backed tools (`list_projects`, `get_current`, `list_open_work`, `list_todos`, `get_history`, `get_status_at`, `get_entry`, `set_project`, `add_status`, `create_todo`, `update_todo`, `convert_next_step`, `complete_entry`, `revoke_completion`), full MCP lifecycle/request-ID/batch validation, accurate tool annotations (`readOnlyHint`/`destructiveHint`/`idempotentHint`), explicit required `status` and `{ entry, inserted }` response on `add_status`, and fail-closed DB startup guards.
- Add `pmgr migrate [--json]` to apply pending schema migrations to an existing ledger without creating business records.
- Export `CURRENT_SCHEMA_VERSION`, `currentWithOpenWork`, `convertNextSteps`, and MCP helpers from `src/index.ts`.

### Changed

- Read-only CLI commands (`next`, `current`, `todos`, `projects`, `list`, `history`, `at`, `export`) now open file-backed ledgers in SQLite read-only mode (`readonly: true, fileMustExist: true`) and reject missing, empty (0-byte), incomplete-schema, unmigrated (< 6), or newer (> 6) ledgers. Missing and empty file errors identify the resolved path and its source. SQLite WAL sidecar permissions may still be required. `:memory:` remains supported.
- Clarify and emphasize in `skills/project-mgr/SKILL.md`, `README.md`, and `README_CN.md` that status caveats such as unpushed local commits (push-on-demand), awaiting deployment/release, and round-level verification disclaimers belong in the current snapshot's `--progress` only and must not create `--next` items or Todos.

### Fixed

- Upgrade `setProjectMetadata`, `importStatuses`, and `createTodo` to `BEGIN IMMEDIATE` write transactions and wrap composite reads (`current`, `currentWithOpenWork`, `openWorkByProject`, `listProjects`, `listTodos`, `history`, `getEntry`) in SQLite read transactions to prevent multi-process lock-upgrade errors and cross-query snapshot races.

## 0.5.3 - 2026-11-04

### Added

- Todo planned `startAt` / `start_at` / `--start-at`, optional `dueAt`, and nullable content (8,000 code units); migration 6, atomic title/content/schedule updates, and explicit clear flags. Times require explicit zones and whole seconds, normalize to UTC, and enforce start <= due when both exist.
- Portable v5 requires the three metadata keys, normalizes before identity comparison, and permits renamed legacy-derived Todos while preserving source/index/UID checks. Old imports default metadata to null. `openWork` JSON exposes metadata; `next`, `current`, and `todos` text append a due suffix.

### Changed

- Agent guidance uses `todo-add --due-at` then `add --next-todo` for new timed actions; dates stay out of titles. Deadline-only changes, including deliberate reschedules, keep the UID; supersede only when the deliverable, occurrence, or scope changes. `todo-update` writes no snapshot/audit; evidence needs a separate, non-atomic `add --progress`. Start/due never turn watches into actions and due triggers no reminder.
- CLI clearing uses `--clear-content`; `--content ""` is an error. HTTP retains 32 KiB, including escaping. Dashboard controls and Todo authorship remain out of scope.
- Document L3: fixed-UID text retries compare current titles after rename; old wording conflicts, current wording may return the stored snapshot without mutation. Back up, build and restart all writers before metadata writes; old-build exports omit metadata and are not complete backups. No release or deployment is implied.

## 0.5.2 - 2026-11-03

### Changed

- Agent guidance (skill, `README.md`, `README_CN.md`, architecture notes): `--next` takes concrete actions only. Watch items and disclaimers go to `--progress`, with gates in the repo `todo.md` and check times in scheduled tasks. Documents reconciling touched commitments before `add`, the `todo-add` + `--next-todo` form for keeping existing work while adding new work, its failure recovery, and when a watch Todo may be retired. `--status` describes the whole project; open Todos do not keep it `active`. No CLI or schema change.

## 0.5.1 - 2026-11-02

### Added

- Export `openWork(db, project?)` and expose it through `pmgr next` / `pmgr status next`, combining open pins, unpinned Todos, and unconverted legacy steps.
- Add live `openWork` to CLI `current --json` and show open work with pin markers in text mode. Historical reads retain their previous shape.
- Add repeatable `add --done-todo` / `--cancel-todo` for atomic closures and `todo-convert` by entry/index, project, or all current legacy sources.

### Changed

- **CLI behavior change:** plain `add` now keeps open pins; `--next` and `--next-todo` append (first-occurrence uid order). Use `--replace-next` to replace or clear pins without changing Todo status. Domain `addStatus` still defaults to replace; imports/exports stay unchanged. Fixed-uid re-pin of an already-carried pin remains a documented L2 limitation for direct API callers.
- Reuse prior open Todos for exact trimmed `--next` titles, including unassigned Todos already pinned on the project, preferring pinned work, then the oldest Todo, while preserving provenance. Duplicate new titles in one write still create separate Todos.
- Make `pmgr next --json` the daily checklist and guide agents to keep, finish, or explicitly retire work before adding new actions. Legacy carry preserves unconverted strings until explicit conversion. No automatic cancellation.
- CLI `current` builds open work in one scan and groups it per project instead of re-querying each project.
- Translate the new Todo/open-work section of `README_CN.md` into Chinese and document the L2 fixed-UID retry limitation in the architecture notes.

## 0.5.0 - 2026-10-29

### Added

- Store new snapshot next work as `nextTodoUids` references. `add --next` creates Todos and those refs in one transaction; `add --next-todo` pins existing UIDs.
- Reject mixed prose and refs, duplicate UIDs, combining `--next` with `--next-todo`, cross-project refs, and project changes that conflict with any historical reference.
- Export version 4 carries refs and every Todo they need, including unassigned Todos referenced by a project export.
- `todos --status open` lists open work. With `--project`, current snapshot pins are ordered first.
- Dashboard activity history and project cards show referenced Todos with live status.

### Changed

- New snapshots no longer persist next-step prose. Legacy string `nextSteps` stay readable. Per-index conversion does not rewrite history; completion copies the full string list until every source index has a Todo, then materializes refs without creating Todos or changing their status.

### Fixed

- Detach the dashboard browser launch so a long-lived browser does not keep the process alive.
- Reject dangling and cross-project `nextTodoUids` from `importStatuses`, and require imported refs to name Todos in the same payload. Entry-only imports declare no Todos, so they cannot reference existing rows.
- Treat a fixed-UID retry of `--next` text as the same write after it has been stored as refs. Portable imports still require an exact snapshot match.

## 0.4.0 - 2026-10-28

### Added

- Add independent Todos with optional project/source links, per-item completion, cancellation, reopening, and CLI commands.
- Create Todos atomically from new next steps and explicitly convert legacy steps without rewriting history.
- Add dashboard activity completion controls and project-filtered Todo views.
- Preserve Todo state in version-3 exports and enforce same-origin local JSON writes.

### Changed

- Guide agents to ask before recording multiple sub-projects, either under one project name or with snapshot tags.
- Sync the Chinese README with CLI help, activity completion, and Todo documentation.

## 0.3.2 - 2026-10-16

- Add general and per-command CLI help, no-argument help, and package version aliases without opening the database.

## 0.3.1 - 2026-10-16

### Changed

- Prefer an installed `pmgr` in the Skill and remove automatic `npx @latest` execution from examples.
- Require explicit status values and evidence-backed historical backfills without a minimum entry count.
- Document database permission handling, stable ledger paths, and read-back verification after writes.

This release updates Skill guidance only; CLI behavior and storage architecture are unchanged.

## 0.3.0 - 2026-10-16

### Added

- Explicit completion of multiple predecessor activities, append-only revocation, and completion-source links in the activity feed.
- Independent Current/Superseded markers, preserved original snapshot details, and a direct entry route with a return-to-list control.
- Migration 3 adds portable entry and event identities and rejects obsolete writers that omit entry UUIDs.

### Changed

- Export is now a version-2 bundle rather than a JSON array or entry-per-line JSONL. JSONL emits one complete bundle per line. Existing consumers must adapt; legacy imports remain supported.
- Imports preserve completion history and recording times, reject conflicting identities atomically, and deduplicate version-2 re-imports. Independently migrated legacy databases may require restoring into a fresh database due to differing UUIDs.

### Fixed

- Invalid percent-encoding in entry/project detail routes returns 400 instead of 500.

## 0.2.0 - 2026-08-07

### Added

- Added local HTTP Web Server & SPA Dashboard via `pmgr serve` (`GET /`, REST API `/api/projects`, `/api/history`, `/api/stats`).
- Added Activity Feed date filtering with native Date Picker (defaulting to Today's local date).
- Added Activity Feed Grouping Mode toggle: Grouped by Project (Default) vs Flat List.
- Made `--status` parameter in `pmgr add` optional (defaults to `completed`, with `done` as a normalized alias).
- Added `countEntries` query for accurate database metrics.
- Fixed XSS vulnerability in Web UI event handling via HTML5 data attribute event delegation.
- Added descending project sorting by latest update timestamp.

## 0.1.7 - 2026-08-07

### Added

- Added project metadata management (`displayName`, `description`, `notes`) and fuzzy search via `projects` / `list --query`.
- Added explicit field clearing for project metadata via `--clear-description` and `--clear-notes` flags in `pmgr set-project`.

## 0.1.6 - 2026-08-03

### Fixed

- Allowed `history` to query recent entries across all projects without `--project`.

## 0.1.5 - 2026-08-03

### Changed

- Matched the Skill picker label to the project name, `project-mgr`, and documented explicit invocation.

## 0.1.4 - 2026-08-03

### Changed

- Renamed the Agent Skill from `project-mgr-status` to `project-mgr`.

## 0.1.3 - 2026-08-03

### Added

- Packaged the `project-mgr-status` Agent Skill for status ledger operations.

### Fixed

- Made the CLI run through npm-created `pmgr` symlinks and corrected the no-install examples.

## 0.1.2 - 2026-08-03

### Changed

- Moved the default database from the command's working directory to the stable per-user path `~/.local/share/project-mgr/project-mgr.sqlite`.

## 0.1.1 - 2026-08-03

### Changed

- Documented npm execution with `npx` and optional global installation.

## 0.1.0 - 2026-08-03

### Fixed

- Approved the required `better-sqlite3` and `esbuild` build scripts for reproducible frozen pnpm installs.
- Made empty human-readable list queries explicit while preserving `[]` JSON output.
- Added top-level CLI action shorthand while keeping `status <action>` compatibility.

### Added

- A local TypeScript CLI and SQLite append-only project status ledger.
- Single-record, JSON, and JSONL atomic writes; current, historical, and point-in-time queries; and restorable exports.
- Strict input validation, `externalRef` idempotency, automatic migrations, and deterministic time ordering.
- `.env_sample` and automatic loading of local `.env` database configuration by the run scripts.
- English usage documentation and a standalone architecture document.
- 100% coverage thresholds for statements, branches, functions, and lines.
