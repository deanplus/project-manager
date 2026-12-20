# Project Manager

[Chinese](README_CN.md)

`project-mgr` is a local-first, append-only ledger for project status. It stores progress, blockers, decisions, and next steps as timestamped status snapshots, so people and AI agents can quickly inspect each project's current state, complete history, or state at a particular time.

The first release provides a local CLI, SQLite, and an optional Agent Skill. It has no HTTP API or long-running service. Data stays on the local machine and requires no account or cloud service.

## Run from npm

Requires Node.js 22+.

Run without installing:

```bash
npx --yes --package project-mgr pmgr current
```

Or install the CLI globally:

```bash
npm install --global project-mgr
pmgr current
```

The database defaults to `~/.local/share/project-mgr/project-mgr.sqlite`, regardless of the directory where `pmgr` is executed. The CLI resolves this to an absolute path using the current user's home directory and creates the parent directory automatically.

Set `PMGR_DB_PATH` to use another location:

```bash
PMGR_DB_PATH=/absolute/path/projects.sqlite npx --yes --package project-mgr pmgr current
```

## Install the Agent Skill

The repository includes the `project-mgr` skill, shown as **project-mgr** in skill pickers. It guides compatible AI agents to add, import, query, and export local project status history. Install it with the [skills CLI](https://skills.sh/docs/cli):

```bash
npx skills add deanplus/project-manager
```

The installer detects supported agents and asks where to install the skill. Install the `pmgr` CLI (globally via `npm install --global project-mgr` or from a local build) so agents can invoke `pmgr` directly without automatic `npx` downloads. Restart or reload the selected agent after installation.

### Invoke the skill

In Codex, write `$project-mgr` in the prompt. Alternatively, type `/pro` and select **project-mgr** from the picker. In other agents, use their explicit skill syntax or select `project-mgr` from the skills menu.

Use normal language after the skill name; the agent translates the request into CLI commands. For example:

```text
Use $project-mgr to show the current status and latest 10 updates for project-mgr.

Use $project-mgr to record this update for project-mgr: active; released the Agent Skill;
next, collect user feedback.

Use $project-mgr to record these updates: api is blocked by authentication; web is active
and the dashboard is complete.

Use $project-mgr with PMGR_DB_PATH=/tmp/project-mgr-test.sqlite to add a test update,
then show its history.
```

The agent should query before writing and ask for missing required values such as the project name, status, or summary.

The skill uses the CLI's target resolution, including native remote mode described below. With no environment override or central config, it defaults to `~/.local/share/project-mgr/project-mgr.sqlite`. For manual or exploratory work, unset `PMGR_REMOTE_URL` and use a dedicated database such as `PMGR_DB_PATH=/tmp/project-mgr-skill-test.sqlite`.

## Build from source

Requires Node.js 22+ and pnpm 10.30.2.

```bash
pnpm install --frozen-lockfile
cp .env_sample .env
pnpm build
```

`.env_sample` provides examples for all environment settings. The copied `.env` file is ignored by Git. `pnpm start` and `pnpm pmgr` automatically load the root `.env`; existing shell environment variables take precedence.

After building, run:

```bash
pnpm start current
```

During development, run the TypeScript CLI directly:

```bash
pnpm pmgr current
```

The default database path is:

```text
~/.local/share/project-mgr/project-mgr.sqlite
```

`PMGR_DB_PATH` is optional in `.env_sample`. Set it in `.env` to use another location, or override it for one command:

```bash
PMGR_DB_PATH=/absolute/path/projects.sqlite pnpm start current
```

Use a literal absolute path in `.env`; `.env` files do not expand `~` or `$HOME`. The database is created automatically when the first valid command runs.

### Use an isolated test database

For manual testing, set a persistent path in `.env` that is separate from production data:

```dotenv
PMGR_DB_PATH=/tmp/project-mgr-manual-test.sqlite
```

Then run commands normally:

```bash
pnpm start add \
  --project test-project \
  --status active \
  --summary "Testing the isolated database"

pnpm start history --project test-project
```

Project keys must match exactly: a record added to `test-project` is not part of `project-mgr` history. Empty human-readable list queries print `No entries found.`; with `--json`, they print `[]`.

Delete `/tmp/project-mgr-manual-test.sqlite` when it is no longer needed.

Automated tests use an in-memory database or SQLite files in the system temporary directory; they do not read or write the default database. `PMGR_DB_PATH=:memory:` also works for one command, but each CLI command runs in a separate process and its data disappears when the command exits, so it is not suitable for consecutive manual tests.

## CLI help and version

```bash
pmgr                    # Show general help
pmgr -h                 # Also: --help or help
pmgr add --help          # Command usage and available options
pmgr help history       # Equivalent to history -h
pmgr -v                 # Also: -V, --version, or version
```

Help and version commands exit successfully without opening or creating a database.
Version output comes from the installed package metadata. The compatible
`pmgr status <command> --help` form is also supported.

## Quick start

Append a project status:

```bash
pnpm start add \
  --project project-mgr \
  --status active \
  --summary "The local status ledger is available" \
  --progress "Completed SQLite and CLI support" \
  --next "Connect a real project" \
  --tag mvp
```

Query the current status of all projects or one project:

```bash
pnpm start current
pnpm start current --project project-mgr --json
```

Query history and the status at a specified time:

```bash
pnpm start history \
  --project project-mgr \
  --since 2026-08-01T00:00:00Z \
  --limit 20 \
  --offset 0

# Recent history across every project.
pnpm start history --limit 20 --json

pnpm start at \
  --project project-mgr \
  --at 2026-08-03T12:00:00+08:00 \
  --json
```

## Write status

`add` requires:

- `--project`: Unique project name. It may contain English letters, numbers, `.`, `_`, and `-`, and must start with a letter or number.
- `--summary`: A summary of this status.

Optional arguments:

- `--status`: One of `idea`, `planned`, `active`, `blocked`, `paused`, `completed`, or `archived` (`done` is accepted as an alias for `completed`). Defaults to `completed` if omitted. It is the project's status: the latest snapshot supplies `current.status`, and open Todos do not keep the project `active`. Record a finished milestone in `--summary`/`--progress` and keep `active` while work continues.

- `--description`: Project introduction or description (updates project metadata).
- `--notes`: Persistent, medium-to-long-term project notes/remarks (e.g., architectural constraints, key caveats; updates project metadata).
- `--progress`: Work done, evidence, and watch/check context (topic, gate, next check, what was not verified).
- `--blocker`, `--next`, `--decision`, and `--tag`: May be specified repeatedly. `--next` takes concrete actions only; see [Actions vs. watch items](#actions-vs-watch-items).
- `--at`: When the status actually occurred. It must be an ISO 8601 timestamp with a timezone; defaults to the current time.
- `--source`: `human`, `agent`, or `import`; defaults to `human`.
- `--external-ref`: A globally idempotent key. A duplicate write to the same project returns the existing record; use by another project is an error.
- `--json`: Emit stable JSON.

### Project Metadata & Fuzzy Search

Set or update a project's display name, description, and notes with `set-project`, or clear metadata using `--clear-description` / `--clear-notes`:

```bash
pnpm start set-project \
  --project project-mgr \
  --display-name "Project Manager" \
  --description "Local-first append-only project status ledger" \
  --notes "Core CLI and Agent Skill are published"

# Clear description or notes
pnpm start set-project --project project-mgr --clear-description --clear-notes
```

List projects or search projects using fuzzy matching across slug, display name, description, notes, latest status summary, and tags with `projects` (or `list`):

```bash
pnpm start projects
pnpm start list --query "ledger"
pnpm start projects --query "mvp" --json
```

## Bulk import

`import` accepts a JSON object, a JSON array, or a JSONL file containing one object per line. Every record is validated before the whole batch is written in one SQLite transaction; any failure rolls back the entire batch. The example below is a legacy entry: string `nextSteps` are kept and do not create Todos. New snapshots created with `add` store `nextTodoUids` instead.

```json
{
  "project": "project-mgr",
  "status": "active",
  "summary": "Core functionality is complete",
  "progress": "CLI and SQLite have passed tests",
  "blockers": [],
  "nextSteps": ["Connect a real project"],
  "decisions": ["The first release provides only a local CLI"],
  "tags": ["mvp"],
  "occurredAt": "2026-08-03T12:00:00+08:00",
  "source": "human",
  "externalRef": "project-mgr-2026-08-03-core"
}
```

```bash
pnpm start import statuses.jsonl
# Equivalent form
pnpm start import --file statuses.jsonl --json
```

Unknown fields, unknown CLI options, extra positional arguments, invalid statuses, and timestamps without a timezone are rejected.

## Local Web Dashboard

Launch a local HTTP server to view project overviews and project activity history in your browser:

```bash
pmgr serve
```

By default, `pmgr serve` listens on `http://127.0.0.1:3000` and automatically opens the web dashboard in your default browser.

Options:

- `--port`: HTTP server port (default: `3000` or `PORT` environment variable).
- `--host`: Host interface to bind (default: `127.0.0.1`).
- `--no-open`: Do not automatically open the web browser.
- `--json`: Output server startup details in JSON format.

### REST API Endpoints

The server also exposes JSON API endpoints:

- `GET /api/projects`: List project overviews (supports `?query=...`).
- `GET /api/projects/:slug`: Detailed metadata and latest status of a specific project.
- `GET /api/history`: Timeline activity log across all or specific projects (supports `?project=...`, `?since=...`, `?until=...`, `?limit=...`, `?offset=...`).
- `GET /api/stats`: Overview metrics (total projects count, status breakdowns, total activity entries count).

## Query and export

| Command       | Purpose                                               | Key options                                                                                                 |
| ------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `projects`    | List all projects or fuzzy search by query            | `--query`, `--json`                                                                                         |
| `set-project` | Set/update project display name, description, & notes | `--project`, `--display-name`, `--description`, `--notes`, `--clear-description`, `--clear-notes`, `--json` |
| `current`     | Current status for all projects or one project        | `--project`, `--json`                                                                                       |
| `history`     | History for all projects or one project, newest first | `--project`, `--since`, `--until`, `--limit`, `--offset`, `--json`                                          |
| `at`          | The latest status at or before a specified time       | `--project`, `--at`, `--json`                                                                               |
| `export`      | Export all records or one project's records           | `--project`, `--format json\|jsonl`                                                                         |
| `serve`       | Start local HTTP server & interactive web dashboard   | `--port`, `--host`, `--open`, `--no-open`, `--json`                                                         |

All actions can also use the compatible `status <action>` form, for example `pmgr status projects`. Human-readable multi-record results list projects and their latest status, or `No entries found.` / `No projects found.` when empty. `add`, `import`, `current`, `projects`, `list`, `set-project`, `history`, `at`, and `serve` support `--json`; `export` uses `--format` to select its format.

Exports omit the database-internal `id` and `recordedAt` fields and can be imported directly. Records are exported from oldest to newest so that restoring them preserves the insertion order of records with the same timestamp:

```bash
pnpm start export --format jsonl > project-statuses.jsonl

PMGR_DB_PATH=/tmp/project-mgr-restored.sqlite \
  pnpm start import project-statuses.jsonl
```

## Development and verification

```bash
pnpm typecheck
pnpm lint
pnpm format-check
pnpm test
pnpm coverage
pnpm build
```

Coverage thresholds for statements, branches, functions, and lines are all 100%. See the [architecture document](docs/architecture.md) for the detailed design.

## Completing earlier activities

Project status and activity completion are separate. Inspect `pmgr history --project demo --json` before linking entries. `status` is the original snapshot; `effectiveStatus` includes explicit follow-up completion, and `isCurrent` identifies the latest project snapshot. Missing `completedBy` does not mean an entry is unfinished.

```bash
# One update completes multiple older entries (local numeric IDs or portable UUIDs).
pmgr add --project demo --status active --summary "Deployment accepted" \
  --completes 12 --completes 15 --source agent --json
# Link an existing follow-up, or correct an erroneous link without deleting history.
pmgr complete --entry 12 --by 18 --source agent --json
pmgr revoke-completion --entry 12 --by 18 --reason "Acceptance still pending" --source agent --json
```

Only link entries whose entire outstanding work is resolved, including blockers and next steps. Same-project links require a strictly later follow-up occurrence time; equal-time links are rejected. A target has one active completion source. Repeating that link is a no-op; revoke before replacing it. `add --completes` writes the snapshot, metadata, and links atomically. Existing history is not automatically reconciled.

Activity cards display Completed with a follow-up link and retain original details in an expandable section. Current/Superseded identifies snapshot recency independently of completion. `/api/entries/<id-or-uid>` and `/?entry=<uid>` open an entry even outside the initial activity page. Date filters select snapshots; completion annotations reflect today's result. `at` continues returning the historical project snapshot without completion evidence; historical completion queries are deferred.

Export now emits a version-2 bundle `{ "version": 2, "entries": [...], "completions": [...] }`. JSONL emits one complete bundle per line. Entries retain UUIDs and recording times; events retain UUIDs and per-target predecessor links, including revocations. Import accepts legacy entry objects/arrays/JSONL and version-2 bundles, checks identity conflicts, and applies each file atomically. Re-importing the same bundle is idempotent. Event order is significant: import events in exported order; divergent histories fail instead of silently merging. Older clients cannot import version-2 bundles. Migration adds UUIDs to existing snapshots without changing their content.

Independently migrated copies of legacy data receive different UUIDs. Cross-import may fail on an existing `externalRef`; no implicit identity adoption occurs. Restore a bundle into a fresh database for a faithful migration. Older writers are rejected if they omit UUIDs. With an existing `externalRef`, `add` retains its existing snapshot and applies explicitly supplied `--completes` links to that snapshot; identical active links are no-ops. Use `complete` to make after-the-fact reconciliation explicit.

### Todos and dashboard actions

Todos own actionable work. A new status snapshot stores ordered `nextTodoUids`
and does not persist next-step prose. CLI `add` now carries open pins by default;
plain `add` no longer clears them, and `--next` appends new work. An exact,
case-sensitive title (after trimming) reuses a prior open Todo in that project
or an unassigned Todo already pinned on it, preferring a current pin, then the oldest Todo. Provenance stays unchanged.
Duplicate new titles within one write still create separate Todos.
Use `--next-todo` to pin an existing UID explicitly.
Do not combine `--next` with `--next-todo`. Duplicate UIDs in one list are rejected.

```sh
pmgr add --project demo --status active --summary "Review queued" \
  --next "Collect logs" --next "Write the note" --source agent --json
pmgr todo-add --title "Unassigned idea" --json
pmgr add --project demo --status active --summary "Pin the idea" \
  --next-todo <todo-uuid> --source agent --json
pmgr next --project demo --json
pmgr todo-update --uid <todo-uuid> --status completed --json
pmgr todo-update --uid <todo-uuid> --status cancelled --json
```

The canonical daily checklist is `pmgr next --json` (also `pmgr status next`).
Do not combine `nextSteps`, `nextTodos`, and `todos` by hand. `--done-todo <uid>`
and `--cancel-todo <uid>` are repeatable and run in the same transaction as the
snapshot. Unpinned work remains visible in the backlog. No Todo is automatically
cancelled by age or similarity.

#### Actions vs. watch items

A Todo is concrete work. Before writing `--next`, ask: "If someone were free
right now, could they start this and finish it by working on it?"

| Kind         | Test result                                                                           | Where it goes                                                                                       |
| ------------ | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Action       | Yes                                                                                   | `--next` (a Todo)                                                                                   |
| Timed action | Yes, at a known time                                                                  | `todo-add --due-at <ISO-time>`, then `add --next-todo <uid>`                                        |
| Watch        | No; waits on a sample, an event, or a time window                                     | Repo `todo.md` (gate, evidence) and a scheduled task for the check time; mention it in `--progress` |
| Disclaimer   | Not concrete work (e.g., unpushed commit, awaiting deploy, "not verified this round") | `--progress` only (do not create `--next` or a Todo)                                                |

Keep status caveats—such as unpushed local commits ("push on demand"), awaiting deployment/release, awaiting confirmation, or "not verified this round"—in the current snapshot's `--progress` only; do **not** create a `--next` item or Todo unless the user explicitly commits to executing it as concrete work.

`--blocker` is for something that stops an action. Do not add `--next` items
that restate the snapshot's own accomplishment. Each item has one owner:

| Surface        | Owns                                                                                                         |
| -------------- | ------------------------------------------------------------------------------------------------------------ |
| Repo `todo.md` | The repo's detailed backlog and watch items: gates, evidence, acceptance criteria                            |
| Scheduled task | When a check runs                                                                                            |
| project-mgr    | The project's current actions: short titles, at most about 5 pins, linking to detail instead of repeating it |

#### Reconcile before every add

1. Run `pmgr next --project P --json`.
2. For each action being written, list open items on the same topic as
   candidates. Keep a **duplicate** (same deliverable or occurrence) under its
   existing UID; retire a **superseded** item (deliverable, occurrence, or scope changed; deadline-only changes keep the UID) with `--cancel-todo` in the same `add`, stating the evidence in
   `--progress`; leave **independent** actions on the same topic open.
3. Reconcile only commitments this write touches; report other suspected
   duplicates or watches instead of closing them.
4. After the write, run `pmgr next --project P --json` again: each kept or new
   open commitment appears once, and each completed or cancelled UID is absent
   (check final statuses with `pmgr todos --project P --json` when needed).

| Situation                                     | Command                                                                                                                                                       |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Keep a pinned item                            | Nothing; carry mode keeps it                                                                                                                                  |
| Pin an existing unpinned item, no new work    | `add --next-todo <uid>`                                                                                                                                       |
| New actions only                              | `add --next "<title>"`; check the returned UIDs                                                                                                               |
| Keep or pin an existing item and add new work | `todo-add --project P --title "<new>" --json` per new action (record each UID), then one `add --next-todo <existing> --next-todo <new> [--cancel-todo <old>]` |

The last form is several commands, not one transaction, and `add` commits
before printing its result. After any failure or uncertain outcome, read
`current`, `todos`, and the complete history (page `history --limit 100
--offset <n>` until a short page; no `--since`) before retrying or cleaning up.
If the final snapshot exists, keep every staged Todo. Otherwise cancel or reuse
only Todos whose UIDs came from this attempt's `todo-add` output and that no
snapshot ever referenced. If state is unreadable or a UID was not recorded,
change nothing and report it. A watch Todo may be retired only after every gate
it carries is recorded in its owning record and any promised check exists as a
verified scheduled task. The [agent skill](skills/project-mgr/SKILL.md) spells
out each step.

`--replace-next` restores replacement behavior: without next work it unpins
everything; with next work it pins only those UIDs. It never closes Todos.
The domain `addStatus` API still defaults to `nextMode: "replace"`; CLI `add`
passes `"carry"` unless `--replace-next` is present. Imports stay strict.

Legacy snapshots retain strings until explicitly converted. A plain carry-mode
`add` preserves the full legacy list and `nextStepsSourceUid` while any index is
unconverted; adding new next work then requires conversion or `--replace-next`.
Conversion is idempotent and appends no snapshot:

```sh
pmgr todo-convert --entry <id-or-uid> --index 0 --json
pmgr todo-convert --project demo --json
# Back up before an explicit, user-run conversion of every current legacy source.
pmgr export --format json > backup.json
pmgr todo-convert --all --json
```

Once all source indices have Todos, the next carry-mode `add` materializes refs
in index order, filtering out closed Todos. Historical snapshots stay unchanged.
`next` combines converted Todos and unconverted strings without duplicates.

`current --json` adds live `openWork` for each project's checklist, while its
stored `nextSteps`, `nextTodoUids`, and live `nextTodos` retain their previous
meaning, including closed pins. Text `current` prints open work with `[pinned]`
markers. `history`, `at`, and `getEntry` do not gain `openWork`; `history` text
and `completeActivity` follow-up copying stay unchanged. `at` returns stored
snapshots without live Todo resolution.

A snapshot may reference Todos that are unassigned or already in that project.
If a Todo appears in any `nextTodoUids`, or is linked to a source entry, its
project cannot be changed. Unpinning the current snapshot does not lift that lock.

Exports containing Todos use version 5 (including null metadata) and include every referenced Todo.
Without Todos, existing version 2/3/4 selection remains. Version 2 and legacy imports
do not invent open work. Dangling, duplicate, mixed, or cross-project refs fail
the whole import. Dashboard writes stay same-origin localhost JSON. Activity
cards still offer **Mark completed**, which appends a follow-up and does not
complete the project or its Todos. Adding a Todo from the dashboard does not
pin it; pinning requires a new snapshot.

### Todo scheduling and editing

`startAt` is an optional **planned start**, not evidence that work began.
`dueAt` is an optional deadline. Both default to null with no inferred dates;
when both exist, start must not exceed due. Use explicit-zone ISO timestamps
with seconds (`2026-11-04T18:00:00+08:00` or `2026-11-04T10:00:00Z`). Output
is canonical UTC without fractions. Date-only, timezone-free, fractional,
invalid-calendar, leap-second and 24:00 values are rejected. Offset hours must
be 00–23 and minutes 00–59; `-00:00` is UTC. No original offset is stored.

```sh
pmgr todo-add --project demo --title "Review quota" \
  --start-at 2026-11-04T18:00:00+08:00 \
  --due-at 2026-11-04T19:00:00+08:00 --content "Check usage and record evidence" --json
pmgr todo-update --uid <todo-uuid> --title "Review provider quota" --content "Updated detail" --json
pmgr todo-update --uid <todo-uuid> --clear-start-at --clear-due-at --clear-content --json
```

Keep `--content` brief; long details belong in the repository `todo.md` or an equivalent owning record.

Title stays required (trimmed, 1–2000 characters). Content is optional multiline
plain text, limited to 8,000 JavaScript code units; empty/whitespace-only text
becomes null, and nonblank text is preserved exactly. `--content ""` is an error; use `--clear-content`. Blank domain/HTTP content and whitespace-only CLI content normalize to null.
Values beginning with `--` are not supported by the CLI parser; file/stdin input
is not included. Each clear flag conflicts with its corresponding value flag.

`todo-update` atomically patches title, content, start/due, status and project;
omitted fields remain unchanged. UID, source entry/index and lifecycle timestamps
cannot be edited. Existing project ownership locks apply. Metadata edits do not
reopen work or reset completion time. No source/author fields are added to Todos.

A new deadline for the same deliverable/occurrence, including a deliberate reschedule, uses in-place `todo-update --due-at`, optionally followed by `add --progress` with the reason; supersede (cancel + new + pin) only when the deliverable, occurrence, or scope changes; separate renewals remain independent Todos.
Edits write no snapshot or audit trail; if evidence or old wording
matters, follow with `add --progress` (a separate command, not an atomic pair).
Timed actions should use `todo-add` and then pin by UID; avoid duplicating dates in
new titles. Existing titles are not rewritten. Dates do not turn watches into
actions and trigger no reminders: scheduled tasks still own check times.

UIDs, pin order and carry behavior are unchanged. Exact-title reuse uses the
current title; the old title is not an alias. All open Todos remain visible,
including future/overdue work. `todos --json`, `next --json`, and
`current --json` expose the fields; `next`, `current`, and `todos` text append ` [due <UTC>]` when due is set; undated lines are unchanged. Dashboard
Todo APIs preserve and return metadata, but new UI controls are deferred. The
entry-linked creation endpoint remains title-only; `/api/todos` supports metadata.
All mutation bodies retain the 32 KiB limit. 8,000 CJK content units plus a 2,000-unit title fit; heavily escaped JSON may still return 413.

Migration 6 adds nullable columns without backfilling dates. Portable v5 requires
all three metadata keys and validates/normalizes their values before same-UID
comparison. Older supported formats import with null metadata and retain their
legacy-title checks; v5 permits a renamed legacy-derived Todo while preserving
its valid source/index and all UID references. Imports remain atomic and reject
conflicts rather than overwriting. JSON and JSONL preserve metadata, including
project-scoped exports of referenced unassigned Todos. Old 0.5.2 rejects v5 files.

Before using this change against a persistent ledger, back up, build the new
code (`pnpm build` for a checkout), and restart the dashboard and all writers.
An old build can open a migrated database but omit metadata from its export;
do not treat that export as a complete backup. No deployment is implied here.

**Known limitation L3:** refs-format snapshots store no original Todo title.
Renaming is lossy; `history.nextTodos` shows current wording, while legacy
`nextSteps` keeps its original strings. A domain fixed-UID text retry with the
old title fails; matching the edited title can return the stored snapshot with
`inserted: false`. Neither writes data. CLI writes use no fixed UID and
`--external-ref` replays remain unchanged. Use UID references for stable retries.

## Read-only guard, `pmgr migrate`, and MCP (`pmgr mcp`)

Read-only CLI commands (`next`, `current`, `todos`, `projects`, `list`, `history`, `at`, `export`) open file-backed databases in SQLite read-only mode (`readonly: true, fileMustExist: true`) without creating a missing ledger or running migrations. Missing, empty (0 bytes), and older schema version (< 6) errors identify the resolved path. Missing and empty file errors also identify the path source (`PMGR_DB_PATH` or default `$HOME`). SQLite databases in WAL mode may require access to existing WAL/shared-memory sidecar files or permission to create them in the parent directory, even for read-only queries. Use `pmgr migrate [--json]` to upgrade an existing older ledger in place without adding business records.

### Local stdio MCP (`pmgr mcp --stdio`)

For sandboxed desktop clients that support local stdio MCP (such as macOS Gemini App: **Custom > Connected Apps > + Custom > Local MCP**), run:

```sh
/absolute/path/to/node /absolute/path/to/project-mgr/dist/cli.js mcp --stdio
```

Set `PMGR_DB_PATH` explicitly in the MCP client environment so redirected `$HOME` directories cannot select the wrong ledger. By default `pmgr mcp` fails closed if the database file does not exist or needs migration; pass `--init` only when creating a new test ledger. All 14 MCP tools reuse the same domain and SQLite transaction logic as the CLI, with `add_status` requiring explicit `status` and returning `{ entry, inserted }`.

### Streamable HTTP MCP (`pmgr mcp --http`) and remote stdio bridge (`pmgr mcp --remote`)

To host a single authoritative ledger on a LAN machine (for example, a Mac mini), run the zero-dependency Streamable HTTP MCP server (`POST /mcp`, `DELETE /mcp`, `GET /health` lightweight liveness):

```sh
# Generate a literal random token first (Node --env-file does not run shell substitution)
openssl rand -hex 32

# Store in a 0600 env file (e.g. ~/.config/project-mgr/mcp.env):
# PMGR_DB_PATH=/Users/<user>/.local/share/project-mgr/project-mgr.sqlite
# PMGR_MCP_HOST=192.168.x.x
# PMGR_MCP_PORT=3100
# PMGR_MCP_TOKEN=<literal-64-hex-token>

/absolute/path/to/node --env-file=/Users/<user>/.config/project-mgr/mcp.env \
  /absolute/path/to/project-mgr/dist/cli.js mcp --http
```

Security and protocol contract:

- **Default bind**: `127.0.0.1:3100` (`--host` / `PMGR_MCP_HOST`, `--port` / `PMGR_MCP_PORT`). Binding to any non-loopback host fails closed unless `PMGR_MCP_TOKEN` is set to at least 32 printable non-whitespace ASCII characters and `PMGR_DB_PATH` is a file-backed database (not `:memory:`). Static Bearer token authentication is a private-deployment convention (not MCP OAuth 2.1); plaintext HTTP should only be used inside a trusted private LAN or behind TLS/Tailscale.
- **Protocol versions**: Streamable HTTP negotiates `2025-11-25`, `2025-06-18`, and `2025-03-26` (`2024-11-05` is stdio-only). `GET /mcp` returns `405` (`Allow: POST, DELETE`), browser `Origin` headers on `/mcp` are rejected with `403`, and `GET /health` is a lightweight `SELECT 1` liveness probe exposing no database metadata.
- **Stdio-to-HTTP bridge**: Clients that only support local stdio MCP (such as macOS Gemini App) can connect to `pmgr mcp --http` without third-party wrappers or any local database:

```sh
# Env: PMGR_MCP_TOKEN=<literal-token> (optional PMGR_MCP_MAX_RESPONSE_BYTES, default 16 MiB)
/absolute/path/to/node /absolute/path/to/project-mgr/dist/cli.js mcp --remote http://192.168.x.x:3100/mcp
```

`pmgr mcp --remote` specifically targets JSON-response Streamable HTTP servers (`pmgr mcp --http`, not SSE-streaming servers), disables HTTP redirects, validates JSON-RPC 2.0 envelopes strictly, and transparently recovers once from server-confirmed `404` expired-session responses (never auto-retrying timeouts or `5xx` errors).

### Native CLI remote mode (`~/.config/project-mgr/config.env` or `PMGR_REMOTE_URL`)

For shell-capable agents, Agent Skills, scripts, and terminals, standard `pmgr` commands (`current`, `history`, `next`, `todos`, `projects`, `list`, `at`, `set-project`, `add`, `todo-add`, `todo-update`, `todo-convert`, `complete`, `revoke-completion`) can talk directly to a remote `pmgr mcp --http` server without configuring MCP in each client.

Native CLI remote support was added after the 0.6.0 release. Before running ledger commands against a remote target, verify that `pmgr --help` lists both `PMGR_REMOTE_URL` and `PMGR_CONFIG_PATH`; install a build with this capability if needed.

Create a `0600` config file at `~/.config/project-mgr/config.env` (overrideable via `PMGR_CONFIG_PATH`):

```dotenv
PMGR_REMOTE_URL=http://192.168.x.x:3100/mcp
PMGR_MCP_TOKEN=<literal-64-hex-token>
```

You can also point `config.env` to a local SQLite ledger with an absolute `PMGR_DB_PATH=/absolute/path/to/project-mgr.sqlite`, or override per-command via environment variables (`PMGR_DB_PATH` for local SQLite, or `PMGR_REMOTE_URL` + `PMGR_MCP_TOKEN` for remote).

Rules and boundaries:

- **Precedence & strict credential binding**: Setting both `PMGR_DB_PATH` and `PMGR_REMOTE_URL` fails closed. Explicit `PMGR_DB_PATH` bypasses `config.env` (keeping isolated test runs deterministic). `PMGR_REMOTE_URL` and `PMGR_MCP_TOKEN` are strictly bound to the same source (`config.env` never attaches an ambient `PMGR_MCP_TOKEN`, and env `PMGR_REMOTE_URL` never reads a token from `config.env`).
- **Fail-closed config loading**: Config files must be regular files (<= 64 KiB, valid UTF-8, allowed keys `PMGR_REMOTE_URL`, `PMGR_MCP_TOKEN`, `PMGR_MCP_MAX_RESPONSE_BYTES`, `PMGR_DB_PATH`, no duplicate or unknown keys, no relative `PMGR_DB_PATH`). Keep permissions `0600` and use plaintext HTTP only on a trusted private LAN or behind TLS/Tailscale.
- **No automatic write retries**: Each remote CLI command opens a short-lived MCP session, runs the tool call once, validates required response fields, and attempts to delete the session in `finally`. The server expires sessions whose cleanup fails. Pre-execution rejections (`401`/`403`/`413`/validation errors) fail cleanly; post-dispatch transport/5xx/malformed errors on writes report an uncertain write outcome without retrying.
- **Remote boundaries**: `add --description` and `add --notes` are rejected in remote mode (use `pmgr set-project` separately to preserve atomicity). Optional remote `--project` filters apply canonical slug validation, and request bodies are bounded by the server's 128 KiB MCP limit. Host-local commands (`import`, `export`, `migrate`, `serve`) fail closed in remote mode; run them on the ledger host or set `PMGR_DB_PATH`. `pmgr --help`, `pmgr --version`, and `pmgr mcp` do not read `config.env`.
