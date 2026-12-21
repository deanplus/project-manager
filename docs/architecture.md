# Architecture

## Design goals

`project-mgr` is a local-first project status ledger combining an **append-only status timeline** (immutable status snapshots, stored `nextTodoUids` refs, and completion/revocation events) with **mutable current state** (project metadata and Todos). Core principles:

- History snapshots and completion events are never overwritten: new status writes append snapshots (idempotent replays can return existing snapshots), while `history.nextTodos` resolves live Todo titles/statuses and `at` returns stored snapshots without live Todo or completion resolution.
- One source of truth: the local CLI, Web Dashboard (`src/server.ts`), and MCP server (`src/mcp.ts`) reuse the same domain and SQLite transaction logic. The remote client and bridge call that server over HTTP.
- Clear time semantics: distinguish when a status occurred from when the system recorded it.
- Portable ledger records: `exportLedger()` exports entries, completion events, and Todos (v2–v5 bundles) that can be imported into a fresh database; full backups including project metadata use SQLite's online backup (`sqlite3 -readonly "$DB" ".backup '$BACKUP'"`) or stopped-writer file copies.

## Module boundaries

```text
User / script / AI agent
    │
    ├──► src/cli.ts     Argument parsing, config.env / target resolution, output formatting,
    │        │          local dispatch or remote MCP HTTP tool dispatch
    │        ├──► src/server.ts   Local Web Dashboard (pmgr serve) & localhost JSON API
    │        ├──► src/mcp.ts      MCP stdio/Streamable HTTP server, --remote bridge,
    │        │                    and callRemoteMcpTool client helper
    │        └──► src/domain.ts   Types, field validation, time normalization, portable conversion
    ▼
src/db.ts               SQLite connection, read-only guards, migrations 1–6, transactions, queries
    │
    ▼
SQLite file (local or hosted via pmgr mcp --http)
```

`src/index.ts` exports only public types and functions. Business validation does not depend on the CLI, so bulk imports, dashboard routes, MCP tools, and direct database API calls use the same rules.

The CLI accepts `pmgr <action>` (and the compatible `pmgr status <action>` form) for all ledger commands (`add`, `next`, `todo-add`, `todos`, `todo-update`, `todo-convert`, `complete`, `revoke-completion`, `import`, `current`, `projects`, `list`, `set-project`, `history`, `at`, `export`, `migrate`, `mcp`, `serve`).

## Data model

The database contains five structures:

- `schema_migrations`: Applied migration versions (1: base tables, 2: project description & notes columns, 3: portable identities and completion events, 4: Todos, 5: snapshot Todo refs, 6: Todo scheduling/content).
- `todos`: Mutable work with immutable UUID/source linkage, title, status, optional planned start/deadline/content, and lifecycle times.
- `projects`: Project slug, display name, description, notes, and creation time.
- `status_entries`: Immutable status snapshots, stable UUIDs, and project foreign keys.
- `completion_events`: Append-only complete/revoke events with UUIDs, source/target entry UUIDs, per-target predecessor UUIDs, recording time, author source, and optional reason.

Key `status_entries` fields:

| Field                                                             | Meaning                                                                                  |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `status`, `summary`, `progress`                                   | Status enum, summary, and completed work                                                 |
| `blockers_json`, `next_steps_json`, `decisions_json`, `tags_json` | JSON-encoded string arrays                                                               |
| `next_todo_uids_json`                                             | NULL for legacy snapshots; a JSON UID array (including `[]`) for ref snapshots           |
| `occurred_at`                                                     | When the status actually occurred, supplied by the caller or generated during validation |
| `recorded_at`                                                     | When the database actually wrote the entry                                               |
| `source`                                                          | `human`, `agent`, or `import`                                                            |
| `external_ref`                                                    | Optional globally unique idempotency key                                                 |

The `project_id, occurred_at DESC, id DESC` index supports current-status and history queries.

## Initialization, target resolution, and migrations

- **Read-only guard**: Read-only CLI commands (`next`, `current`, `todos`, `projects`, `list`, `history`, `at`, `export`) open file-backed databases with `readonly: true, fileMustExist: true` and fail closed on missing, empty (0-byte), incomplete-schema, unmigrated (`< 6`), or newer (`> 6`) databases without creating files or running migrations. WAL mode may still require access to sidecar files or permission to create them in the parent directory.
- **Writable initialization & migrations**: Writable CLI commands (`add`, `set-project`, `todo-add`, `todo-update`, `todo-convert`, `complete`, `revoke-completion`, `import`, `serve`) and `pmgr migrate` open with `openLedger()` (enabling foreign keys and applying migrations 1 through 6 inside `BEGIN IMMEDIATE` so concurrent openers cannot interleave). `pmgr migrate` additionally requires the existing file. `pmgr mcp --stdio` and `pmgr mcp --http` fail closed on missing or unmigrated ledgers by default; `--init` enables creation and migration, and should be reserved for a confirmed brand-new ledger. Use `pmgr migrate` for an existing older ledger.
- **CLI target resolution**: Standard read/write CLI commands on remote-capable builds resolve their target in strict precedence: (1) explicit env `PMGR_DB_PATH` (local SQLite, bypassing config files) or `PMGR_REMOTE_URL` (remote `pmgr mcp --http` endpoint with optional token strictly from env `PMGR_MCP_TOKEN`; setting both targets fails closed); (2) config file at `PMGR_CONFIG_PATH` or default `~/.config/project-mgr/config.env` (`readBoundedConfigBuffer` enforces regular file and `<= 64 KiB`; `parseConfigFileContent` checks valid UTF-8, allowed keys, duplicate keys, absolute `PMGR_DB_PATH`, and mutually exclusive targets; `resolveCliTarget` binds URL/token to the same source; POSIX `0600` is recommended for users, not enforced at runtime); (3) default local SQLite path `~/.local/share/project-mgr/project-mgr.sqlite` (non-memory writable opens create parent directories automatically). Host-local commands (`import`, `export`, `migrate`, `serve`) fail closed in remote mode; `--help`, `--version`, and `pmgr mcp` do not read `config.env`. Older releases (`<= 0.6.0`) ignore native CLI config and remote target settings; native CLI remote/config mode was introduced in `0.7.0`.

## Write flow

A single write proceeds as follows:

1. Reject unknown fields and validate the project name, status, source, string arrays, and time.
2. Normalize all timestamps to UTC ISO 8601 strings.
3. In a transaction, check `externalRef`: repeated calls for the same project return the existing entry; cross-project conflicts fail.
4. Create the project when needed, then append a status snapshot.
5. Read and return the final entry from the database.

Bulk import validates all input first, then executes the same write logic for each entry in one transaction. A database constraint or any failed write rolls back the entire batch.

## Query semantics

- Current status: take the first entry for each project ordered by `occurred_at DESC, id DESC`.
- History: use the same occurrence-time and ID descending order, with inclusive `since` / `until` bounds and `limit` / `offset`.
- Status at a time: take the first entry with `occurred_at <=` the specified time.
- Same occurrence time: the later-written, larger `id` wins, keeping results deterministic.

Scheduling timestamps use whole-second UTC; lifecycle timestamps retain milliseconds. Ordering is lexical only within one canonical family; compare across families by parsed instant.

## Import and export

Version-2 exports contain `{version: 2, entries, completions}`. Both JSON and JSONL emit a complete bundle, with one bundle per line for JSONL. Local numeric IDs and computed annotations are excluded; UUIDs, original source, occurrence/recording times, and all completion/revocation events are retained. Legacy entry-only objects, arrays, and JSONL remain importable. A file is applied atomically. UUID conflicts and divergent per-target event chains fail explicitly; repeated bundle imports are idempotent. Export reads raw snapshots in a single read transaction rather than computing discarded annotations.

Exports have no record limit and read raw snapshots directly in oldest-to-newest order. When restoring to an empty database, entries with the same `occurredAt` receive IDs in their original append order, so the current status remains the same.

## Consistency and limits

- SQLite transactions guarantee atomic single writes and bulk imports.
- `externalRef` is unique across the entire database; cross-project reuse is explicitly rejected.
- Current status is derived from history; no separate cache table can drift.
- `exportLedger()` exports portable `entries`, `completions`, and `todos` (v2–v5) and does not include project `displayName`, `description`, `notes`, or metadata-only projects; complete consistent backups require SQLite online backup (`sqlite3 -readonly "$DB" ".backup '$BACKUP'"`) or copying files only after all writers/servers have stopped.
- Local dashboard mutations (`pmgr serve`) enforce same-origin localhost `Host`/`Origin` checks and a 32 KiB body limit; remote Streamable HTTP MCP (`pmgr mcp --http`) enforces mandatory >=32-char `PMGR_MCP_TOKEN` Bearer auth on non-loopback bindings, browser `Origin` rejection (`403`), and a 128 KiB request limit (private-LAN / TLS / Tailscale deployment convention, not multi-tenant OAuth).
- JSON arrays are stored as text. Evaluate a normalized schema only when cross-field full-text search or complex tag statistics are needed.

## Activity completion

`add --completes` inserts the snapshot and explicit links atomically. `complete` links an existing follow-up; `revoke-completion` appends a correction with a required reason. Only strictly later same-project follow-ups are valid. Exactly one active completion source is allowed per target. Original snapshot fields remain unchanged.

History/current/detail reads return original status, effective status, recency, and completion evidence independently of pagination/date filters. `at` retains snapshot-only semantics. Cards display Completed plus a navigable source while retaining original details. The project current state still comes from the latest snapshot.

Migration 3 backfills random UUIDs and rejects inserts lacking a UUID, so old writers fail explicitly instead of creating unreadable records. Independently migrated copies of legacy data have different UUIDs; importing across them may fail on an existing external reference. There is no automatic identity adoption or cross-database reconciliation. Export from one authoritative ledger and restore into a fresh database when migrating.

## Independent Todos (migration 4)

`todos` stores stable UUIDs, title, optional project/source UUID, optional legacy
step index, status, creation time, and completion time. Source links constrain
project ownership. A unique source/index pair makes conversion retry-safe.
New `addStatus` calls with next-step text create or reuse exact-title open Todos
and store `nextTodoUids` in the same transaction, leaving string `nextSteps` empty. Imports do not implicitly
create work. Legacy rows keep string `nextSteps` and leave `next_todo_uids_json`
NULL. Todos are editable current state, while activity snapshots and their
completion events remain append-only. Legacy version-3 bundles include Todos without
refs and version-4 bundles also carry `nextTodoUids`; extended Todo exports now use version 5. Conflicts, dangling refs,
and cross-project refs reject the entire import rather than overwrite changes.

The local dashboard exposes JSON POST routes for Todo creation/update, explicit
step conversion, and activity completion. Activity completion appends a follow-up
retaining current project status and links the original activity. Todo state is
independent. Mutations reject non-local Host headers, cross-origin requests,
non-JSON bodies, and bodies exceeding 32 KiB.

Completion follow-ups preserve all current snapshot context. If the latest
snapshot already stores `nextTodoUids`, the follow-up copies that list and does
not create Todos. If it still has legacy strings, the follow-up copies the full
original list and `nextStepsSourceUid` until every source index has a Todo, then
writes refs in that index order without changing Todo status. `nextStepsSourceUid`
points directly at the original string source (same project and identical text).
UI rendering and server-side conversion reuse that source's Todos, including
after export/import; copying context never creates a second conversion identity.

`current` and `history` add `nextTodos`, a live resolution of stored refs.
`at` returns the stored snapshot only, so resolved titles there are not historical.

## Current open work and CLI carry behavior

`openWork(db, project?)`, exported through `src/index.ts`, is the shared read
model behind the canonical daily checklist `pmgr next --json`. Never combine
`nextSteps`, `nextTodos`, and `todos` manually. For each project it emits open
pins in index order, converted legacy Todos or unconverted `legacy-step` items,
then other open project Todos ordered by `createdAt, uid`. A Todo appears once.
Global output follows `current()` order; projects with Todos but no snapshot
follow in slug order, then unassigned unpinned open Todos. A pinned unassigned
Todo is grouped under the pinning project without changing its stored ownership;
if multiple current projects pin it, the first project in current order wins.
Reads never create work. Only CLI `current` adds `openWork`; historical reads,
server/dashboard projections remain compatible; migration 6 and portable v5 extend Todo records as described below.

Before `add`, agents run `pmgr next --project P --json`: keep work by doing
nothing, finish it with `--done-todo`, retire superseded work with `--cancel-todo`,
and use `--next` only for new actions. Status prose belongs in summary/progress;
blockers belong in `--blocker`. No age- or similarity-based cancellation occurs.

A Todo is concrete work someone can start now (or at a stated time) and finish
by working on it. Watch items (waiting on samples, external events, or time
windows) and disclaimers are not Todos: their gates live in the owning repo's
`todo.md` and scheduled tasks, and snapshots mention them in `--progress`. The
product does not enforce this split; it is agent guidance in the skill and
READMEs, and no schema field distinguishes watches. Agents reconcile only the
commitments a write touches: topic finds candidates, duplicates keep their UID,
superseded items are cancelled in the same `add`. Because `--next` and
`--next-todo` stay mutually exclusive, keeping an existing item while adding new
work uses `todo-add` followed by one UID-only `add`. That sequence is not atomic
across commands, and CLI `add` commits before printing its result, so recovery
reads back current state and complete paged history before cancelling any staged
Todo. See [Next actions vs. watch items](requirements/next-actions-vs-watch-items.md).

The domain `addStatus` accepts write-only `nextMode` and `closeTodos` options.
Its default remains `replace`; imports reject these non-portable fields. CLI
`add` now passes `carry`, so a plain write keeps open pins instead of clearing
them. `--replace-next` explicitly replaces pins, including clearing with no
next work, and never closes Todos. Inside one immediate transaction, identity
replays return first, validated closures use `updateTodo`, carried pins filter
open status, and resolved UIDs keep first-occurrence order when already carried. Exact-title
reuse considers prior open Todos of the project plus unassigned open Todos in
its current pins, preferring pins, then `createdAt, uid`; provenance and
ownership stay unchanged. Repeated new titles within the write still create
separate Todos. Fixed-UID carry retries compare stored pins and live Todo titles rather
than recomputing from current Todo statuses; portable imports retain strict
equality.

Known limitation (L2): first-occurrence order means a carry write that re-names
an already-carried pin does not end the stored list with that uid. An identical
fixed-UID retry of such a write therefore throws `conflicting entry uid`. This
is accepted: CLI writes never pass fixed UIDs, and `--external-ref` replays are
unaffected. Carry order and the strict-suffix rule are intentionally unchanged.

Known limitation (L3): after a Todo rename, the original fixed-UID text payload
fails with `conflicting entry uid`; text matching the current title can return
the stored entry with `inserted: false`. Neither path mutates a Todo or snapshot.
Original per-pin titles are not stored; imports retain strict portable equality,
CLI writes never pass fixed UIDs, and `--external-ref` replay is unaffected.
Renames are lossy for refs-format history (`nextTodos` resolves live titles),
while legacy `nextSteps` retains its old strings. Record old wording in progress
if it matters.

Partially converted legacy carry writes preserve all strings and their effective
source UID. New next work requires `todo-convert` or `--replace-next`. CLI
`todo-convert --entry <ref> --index <n>`, `--project P`, and `--all` use the
existing idempotent conversion function without appending a snapshot. Once all
indices are converted, the next carry write materializes open refs in index
order. `completeActivity` retains its existing pin-copying semantics.

## Todo scheduling and editing (migration 6)

Nullable `start_at`, `due_at`, and `content` map to `startAt`, `dueAt`, and
`content`. Start means planned start and is independently optional from due;
both default to null with no inference. A dedicated parser accepts whole-second
ISO timestamps with explicit zones and emits UTC; it rejects fractions, calendar
overflow, 24:00, leap seconds, lowercase t/z and invalid offsets (hours 00–23,
minutes 00–59; `-00:00` is UTC). The merged row must satisfy start <= due when
both exist. Lifecycle timestamps and status transitions are independent.
Content is plain multiline text, at most 8,000 code units; blank maps to null.
HTTP mutation bodies remain bounded at 32 KiB, so heavily escaped text can hit
413 before domain validation.

Updates merge supplied fields under `BEGIN IMMEDIATE`; omission preserves,
explicit null clears nullable fields, and invalid patches write nothing.
UID/source/index/creation/completion timestamps are not patchable; project
ownership locks remain. Pins and carry operate on the same UID, and exact-title
reuse follows current wording. Open-work JSON includes all three fields; `next`,
`current`, and `todos` text append ` [due <UTC>]` for dated work only.

Portable v5 requires all three keys (null allowed), normalizes metadata before
same-UID comparison, and validates start/due ordering. Only v5 relaxes legacy
source-title equality; source existence/project/index bounds, refs UID checks,
and source/index uniqueness remain strict. Old formats get null metadata and
retain title checks. Before persistent writes, back up, build the new revision,
and restart all dashboard/writer processes. An older build can open the database
but silently lose metadata in exports; those are not complete backups.

Agent guidance: new timed actions use `todo-add --due-at` and then
`add --next-todo`; times stay out of new titles. A new deadline for the same deliverable/occurrence, including a deliberate reschedule, uses in-place `todo-update --due-at`, optionally followed by `add --progress` with the reason; supersede (cancel + new + pin) only when the deliverable, occurrence, or scope changes; separate renewals remain independent Todos.
Staging creation is separate from that transaction. `todo-update` writes
no snapshot/audit: record evidence with a subsequent `add --progress`, a
non-atomic pair. Start/due never make a watch actionable and due triggers no
reminder; scheduled tasks still own check times.
