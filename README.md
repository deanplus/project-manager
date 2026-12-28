# Project Manager

[Chinese](README_CN.md)

`project-mgr` is a local-first project status ledger for humans and AI agents. It combines an **append-only status timeline** (timestamped snapshots of progress, blockers, decisions, and completion events) with **mutable project metadata and Todos** (actionable next steps with optional schedules and notes).

- **Append-only timeline**: Status snapshots (`add`), completion/revocation events (`complete`, `revoke-completion`), and each snapshot's stored `nextTodoUids` reference list are never overwritten.
- **Mutable current state**: Project metadata (`set-project`) and Todos (`todo-add`, `todo-update`) can be edited in place. When reading history, `history` resolves `nextTodos` using each referenced Todo's **current live title and status**, while `at` returns the stored snapshot and raw refs without historical Todo wording or historical completion state.
- **Deployment modes**: Runs directly against a local SQLite file by default (no account or cloud service), with an optional local Web Dashboard (`pmgr serve`), stdio/HTTP MCP modes (`pmgr mcp`), and native remote CLI support on remote-capable builds.

## Install & Quick Start

Requires **Node.js 22+**.

### 1. Install the CLI

Install globally (recommended for predictable local execution, offline use, and avoiding repeated native `better-sqlite3` module resolution):

```bash
npm install --global project-mgr
```

To try one command, use an empty directory outside the source checkout so npx does not pick up the unbuilt local package.

```bash
npx --yes --package project-mgr pmgr --help
```

This prints help once. It does not install `pmgr` on your PATH. The Bash examples below assume a global install. To keep using npx, replace each `pmgr` command with `npx --yes --package project-mgr pmgr`, keeping any preceding `env` and database settings in place.

> [!NOTE]
> **Native CLI remote mode** (`config.env` / `PMGR_REMOTE_URL`) requires **`project-mgr` 0.7.0+** (see [Native CLI remote mode](#2-connect-client-machines-via-native-cli-remote-mode)). Older releases (`<= 0.6.0`) ignore `config.env`, `PMGR_CONFIG_PATH`, and `PMGR_REMOTE_URL`, including local database paths in `config.env`. When relying on `PMGR_CONFIG_PATH`, `config.env`, or `PMGR_REMOTE_URL` to select any ledger, check the exact command's help for both `PMGR_REMOTE_URL` and `PMGR_CONFIG_PATH` before running ledger commands. For an explicitly selected local SQLite ledger, use `PMGR_DB_PATH` with `PMGR_REMOTE_URL` unset.

### 2. Try in an isolated sandbox ledger

Read-only commands (`current`, `next`, `todos`, `projects`, `list`, `history`, `at`, `export`) open file-backed SQLite databases in read-only mode (`readonly: true, fileMustExist: true`) and intentionally fail rather than auto-creating a missing database file. A write command (`add`, `set-project`, `todo-add`, `import`) or `pmgr mcp --init` initializes a new local SQLite file.

To try `pmgr` safely without affecting any existing local or remote ledger, use a dedicated temporary directory:

```bash
DEMO_DIR="$(mktemp -d)" || exit 1
DEMO_DB="$DEMO_DIR/demo.sqlite"

env -u PMGR_REMOTE_URL PMGR_DB_PATH="$DEMO_DB" pmgr add \
  --project demo \
  --status active \
  --summary "Initialized the demo ledger" \
  --progress "Created the first status snapshot" \
  --next "Inspect current status and open work"

env -u PMGR_REMOTE_URL PMGR_DB_PATH="$DEMO_DB" pmgr current
env -u PMGR_REMOTE_URL PMGR_DB_PATH="$DEMO_DB" pmgr next
env -u PMGR_REMOTE_URL PMGR_DB_PATH="$DEMO_DB" pmgr history --project demo

rm -rf "$DEMO_DIR"
```

`add` prints the new snapshot as JSON. Look for `demo` with status `active` and “Inspect current status and open work” marked `[pinned]` in `current`. The same Todo and its UID appear in `next`, and `history` shows “Initialized the demo ledger”.

### 3. Initialize your real ledger

By default, `pmgr` stores local data at `~/.local/share/project-mgr/project-mgr.sqlite` (creating parent directories automatically on the first write).

Before writing to your real ledger, check whether `PMGR_DB_PATH`, `PMGR_REMOTE_URL`, `PMGR_CONFIG_PATH`, or `~/.config/project-mgr/config.env` is already configured so you do not write to an unintended target. To initialize the default local SQLite ledger unambiguously:

```bash
env -u PMGR_REMOTE_URL PMGR_DB_PATH="$HOME/.local/share/project-mgr/project-mgr.sqlite" \
  pmgr set-project --project my-project --description "Project overview"

env -u PMGR_REMOTE_URL PMGR_DB_PATH="$HOME/.local/share/project-mgr/project-mgr.sqlite" \
  pmgr add --project my-project --status active \
  --summary "Ledger initialized" \
  --next "Define the first milestone"
```

Subsequent commands like `pmgr current`, `pmgr next`, and `pmgr serve` use the default database automatically only when neither environment variables nor a config file select another target. Otherwise continue passing the explicit local database path (with `PMGR_REMOTE_URL` unset), or configure that path in a config file supported by your build.

## CLI Help & Version

```bash
pmgr                    # Show general help
pmgr -h                 # Also: --help or help
pmgr add --help         # Command usage and available options
pmgr help history       # Equivalent to history -h
pmgr -v                 # Also: -V, --version, or version
```

Help and version commands exit without opening or creating a database and do not read `config.env`. All actions also accept the compatible `pmgr status <action>` form (for example `pmgr status current`).

## Everyday CLI Guide

### Record status snapshots (`add`)

```bash
pmgr add \
  --project my-project \
  --status active \
  --summary "Completed authentication middleware" \
  --progress "JWT verification and integration tests pass" \
  --next "Add rate limiting" \
  --decision "Keep session tokens stateless" \
  --tag backend
```

Required arguments:

- `--project`: Unique project slug (letters, numbers, `.`, `_`, `-`; must start with a letter or number).
- `--summary`: Concise milestone or status headline.

Key optional arguments:

- `--status`: One of `idea`, `planned`, `active`, `blocked`, `paused`, `completed`, or `archived` (`done` is accepted as an alias for `completed`). **Always pass `--status` explicitly**: for backwards compatibility, omitting `--status` currently defaults to `completed`. `--status` describes the whole project (`current.status` comes from the latest snapshot, and open Todos do not keep a project `active`).
- `--progress`: Work done, verification evidence, and status caveats (e.g., unpushed commits, awaiting deploy/approval, unverified rounds, or watch context).
- `--blocker`, `--next`, `--next-todo`, `--done-todo`, `--cancel-todo`, `--decision`, `--tag`, `--completes`: Repeatable flags.
- `--replace-next`: Replace or clear pinned Todos instead of carrying existing open pins.
- `--description` / `--notes`: Update project metadata alongside local `add` (rejected in remote mode; use `pmgr set-project` instead).
- `--at`: ISO 8601 timestamp with timezone for when the status occurred (defaults to now).
- `--source`: `human`, `agent`, or `import` (defaults to `human`).
- `--external-ref`: Globally unique idempotency key. Replaying the same key on the same project returns the existing snapshot; using it on another project fails. The CLI prints the entry itself (MCP `add_status` also returns an `inserted` flag). A replay does not apply new Todo closures, but explicitly supplied `--completes` links can still be applied to the existing snapshot. Do not reuse a key for a distinct update.
- `--json`: Emit stable JSON.

### Manage Todos (`--next`, `todo-add`, `todo-update`, `next`)

`add --next` and `todo-add` manage the **same Todo entity**. Choose the command by intent:

| User intent                                                      | Command                                 |
| ---------------------------------------------------------------- | --------------------------------------- |
| Record progress and add/pin simple next steps in one transaction | `pmgr add ... --next "<title>"`         |
| Create an independent, unassigned, timed, or detailed Todo       | `pmgr todo-add --title "<title>" [...]` |
| Pin an existing Todo UID onto a status snapshot                  | `pmgr add ... --next-todo <uid>`        |

Core rules:

- **Canonical daily checklist**: Use `pmgr next [--project <name>] [--json]` (also `pmgr status next`). Do not merge `nextSteps`, `nextTodos`, and `todos` by hand.
- **Reconcile before and after each update**: Run `pmgr next --project P --json` before `add`. Keep an existing UID for the same deliverable or occurrence, explicitly cancel superseded work with `--cancel-todo` in the same `add` and record why in `--progress`, and leave independent work open. Reconcile only commitments the update touches. Read `next` again after writing, and check final statuses with `todos` when needed. If initializing a confirmed brand-new local ledger, the initial missing-file error is expected; initialize it and read back afterward.
- **Carry mode by default**: Plain CLI `add` carries existing open pins instead of clearing them, and `--next` appends new work. Exact trimmed, case-sensitive titles reuse an existing open Todo in the project (or an unassigned Todo already pinned on it), preferring a current pin, then oldest by creation time and UID. Duplicate new titles within one `add` still create separate Todos. Use `--replace-next` to replace or clear pins without closing Todos.
- **Atomic closures with `add`**: Pass repeatable `--done-todo <uid>` and `--cancel-todo <uid>` to close Todos in the same transaction as the new snapshot. No Todo is ever automatically cancelled by age or similarity.
- **`todo-add` specifics**: Every `todo-add` call creates a new distinct UID without appending a snapshot. Passing `--project` requires the project to already exist. Unassigned Todos (`project: null`) can be created without `--project` and later pinned on a project via `add --next-todo <uid>` while staying unassigned; once referenced in any `nextTodoUids` or linked to a source entry, a Todo's project cannot be changed.
- **Mixed staging (`todo-add` + `add --next-todo`) & failure recovery**: `add` rejects combining `--next` and `--next-todo`, and duplicate UIDs in one list. To pin an existing unpinned Todo while adding new work, run `pmgr todo-add --project P --title "<new>" --json` for each new item (recording every returned UID), then run one `pmgr add --project P --status <status> --summary "..." --next-todo <existing> --next-todo <new> [--cancel-todo <old>] --json`. Because these commands are not one transaction and `add` commits before printing its result, after any failure or uncertain outcome read `pmgr current --project P --json`, `pmgr todos --project P --json`, and complete paged history (`pmgr history --project P --limit 100 --offset <n> --json` until a page has fewer than 100 rows, without `--since`) before retrying or cleaning up. If a snapshot has this write's summary and staged UIDs, keep every staged Todo and do not retry. Otherwise cancel (`todo-update --uid <uid> --status cancelled`) or reuse only UIDs recorded from this attempt that no snapshot references. Re-plan before an `add` with incomplete staging; a title or creation-time match does not establish ownership. If state is unreadable or a UID was lost, change nothing for the affected Todos and report it.

#### Scheduling & editing Todos (`todo-add`, `todo-update`)

```bash
pmgr todo-add --project my-project --title "Review provider quota" \
  --start-at 2026-11-04T18:00:00+08:00 \
  --due-at 2026-11-04T19:00:00+08:00 \
  --content "Check usage and record evidence" --json

pmgr todo-update --uid <todo-uuid> --title "Review API quota" --due-at 2026-11-05T19:00:00+08:00 --json
pmgr todo-update --uid <todo-uuid> --clear-start-at --clear-due-at --clear-content --json
pmgr todo-update --uid <todo-uuid> --status completed --json
```

- `startAt` (planned start) and `dueAt` (deadline) are independently optional and default to `null` (no inferred dates and no built-in reminders). When both exist, `startAt <= dueAt` is enforced.
- Timestamps must be whole-second ISO 8601 with an explicit timezone (`YYYY-MM-DDTHH:mm:ssZ` or `YYYY-MM-DDTHH:mm:ss±HH:mm`, offset hours `00`–`23`, minutes `00`–`59`, `-00:00` is UTC; date-only, fractional seconds, `24:00`, leap seconds, and lowercase `t`/`z` are rejected). Stored and emitted output is canonical UTC.
- Title is required (trimmed, 1–2,000 characters). `--content` is optional multiline plain text up to 8,000 JS code units (blank/whitespace-only normalizes to `null`; `--content ""` is an error—use `--clear-content`). Clear flags conflict with their value flags, and CLI values starting with `--` are unsupported.
- `todo-update` atomically patches supplied fields (`title`, `content`, `startAt`, `dueAt`, `status`, `project`) while leaving omitted fields unchanged. It writes no snapshot or audit record; if old wording or reschedule evidence matters, follow with `pmgr add --progress ...`.
- A reschedule of the same deliverable or occurrence keeps its UID via `todo-update --due-at`; cancel and create a new Todo only if the deliverable, occurrence, or scope changes. Future and overdue open Todos remain visible.
- `next`, `current`, and `todos` text output appends ` [due <UTC>]` when `dueAt` is set; full metadata is exposed in `--json`.

#### Actions vs. watch items & legacy conversion

A Todo is concrete work someone can start and finish by working on it:

| Kind         | Where it goes                                                                                                |
| ------------ | ------------------------------------------------------------------------------------------------------------ |
| Action       | `--next` (or `todo-add`)                                                                                     |
| Timed action | `todo-add --due-at <ISO-time>`, then `add --next-todo <uid>`                                                 |
| Watch        | Repo `todo.md` (gate/evidence) and a scheduled task for check time; mention in `--progress`                  |
| Disclaimer   | `--progress` only (e.g., unpushed commits, awaiting deploy/approval, unverified rounds—do not create a Todo) |

A watch Todo can be retired only after every gate and its evidence is recorded in the owning record and any promised check is in a verified scheduled task. Record those destinations in `--progress` when cancelling it.

Legacy string `nextSteps` remain readable until explicitly converted with `pmgr todo-convert` (idempotent, appends no snapshot):

```bash
pmgr todo-convert --entry <id-or-uid> --index 0 --json
pmgr todo-convert --project my-project --json
```

For an explicitly requested conversion of every current legacy source, set `$DB` to the intended absolute local ledger path and `$BACKUP` to a new, absolute backup file path on the ledger host. Convert only after a successful full backup of that same ledger:

```bash
test -n "$DB" && test -n "$BACKUP" && test ! -e "$BACKUP" && \
  sqlite3 -readonly "$DB" ".backup '$BACKUP'" && \
  env -u PMGR_REMOTE_URL PMGR_DB_PATH="$DB" pmgr todo-convert --all --json
```

While any legacy index is unconverted, a plain carry-mode `add` preserves the full legacy list and its source UID. New next work then requires conversion or `--replace-next`. After all indices have Todos, the next carry-mode `add` materializes open refs in index order; historical snapshots remain unchanged.

See [skills/project-mgr/SKILL.md](skills/project-mgr/SKILL.md) for the full agent reconciliation checklist and [Architecture](https://github.com/deanplus/project-manager/blob/main/docs/architecture.md) (local path `docs/architecture.md` in a source checkout) for carry/migration internals and known retry limitations (L2/L3).

### Project metadata & fuzzy search (`set-project`, `projects`, `list`)

```bash
pmgr set-project \
  --project my-project \
  --display-name "My Project" \
  --description "Local-first project status ledger" \
  --notes "Long-term architectural constraints go here"

pmgr set-project --project my-project --clear-description --clear-notes
pmgr projects
pmgr list --query "ledger" --json
```

`projects` (alias `list`) fuzzy-matches across slug, display name, description, notes, latest status summary, and tags.

### Query, time travel & activity completion (`current`, `history`, `at`, `complete`)

```bash
pmgr current
pmgr current --project my-project --json
pmgr history --project my-project --since 2026-08-01T00:00:00Z --limit 20 --offset 0
pmgr history --limit 20 --json
pmgr at --project my-project --at 2026-08-03T12:00:00+08:00 --json
```

- `current --json` includes live `openWork` alongside raw `nextSteps`, `nextTodoUids`, and live `nextTodos`; text `current` prints open work with `[pinned]` markers.
- `history` includes original `status`, `effectiveStatus`, `isCurrent`, `completedBy`, and live `nextTodos`.
- `at` returns the stored historical snapshot at or before `--at` without live Todo resolution or historical completion evidence.

Link completed predecessor activities without rewriting history:

```bash
pmgr add --project my-project --status active --summary "Deployment accepted" \
  --completes 12 --completes 15 --source agent --json
pmgr complete --entry 12 --by 18 --source agent --json
pmgr revoke-completion --entry 12 --by 18 --reason "Acceptance still pending" --source agent --json
```

Inspect `history --project P --json` first. Link an earlier entry only when all its commitments, including blockers and next steps, have been resolved; missing `completedBy` alone does not establish unfinished work. Completion links require the same project, a strictly later follow-up occurrence time, and at most one active completion source per target (revoke before replacing). Repeating an identical active link is a no-op. `add --completes` writes the snapshot and links atomically; completion annotations reflect current evidence independently of history date filters.

### Local Web Dashboard (`pmgr serve`) & REST API

```bash
pmgr serve                      # Listens on http://127.0.0.1:3000 and opens browser
pmgr serve --port 3000 --host 127.0.0.1 --no-open --json
```

Exposed JSON endpoints:

- `GET /api/projects` (supports `?query=...`)
- `GET /api/projects/:slug`
- `GET /api/history` (supports `?project=...`, `?since=...`, `?until=...`, `?limit=...`, `?offset=...`)
- `GET /api/entries/:idOrUid` (and web route `/?entry=<uid>`)
- `GET /api/stats`
- `GET` / `POST /api/todos` and dashboard action endpoints

Dashboard security and behavior boundaries:

- Dashboard mutations accept **same-origin localhost JSON requests only** (`Host` and `Origin` validated) with a **32 KiB** request body limit (heavily escaped JSON can return `413` even within the 8,000-code-unit content limit).
- Adding a Todo from the dashboard does not pin it (pinning requires a new snapshot); **Mark completed** on an activity card appends a follow-up snapshot and does not complete the project or its Todos. Dashboard UI controls for editing `startAt`/`dueAt`/`content` are deferred, while APIs preserve existing metadata.

### Backup, import, export & migrations

#### Complete backup vs. portable export

- **Complete consistent backup (recommended)**: `pmgr export` outputs portable `entries`, `completions`, and `todos` (versions 2–5), and **does not include project `displayName`, `description`, `notes`, or metadata-only projects**. To back up the entire ledger consistently (including project metadata and committed WAL data), use SQLite's online backup opened in read-only mode on the source database (confirming `$DB` is the intended ledger and `$BACKUP` is a new file):
  ```bash
  sqlite3 -readonly "$DB" ".backup '$BACKUP'"
  ```
  File-level copying is safe **only** after stopping all writers and servers (`pmgr serve`, `pmgr mcp`) so every connection is closed and files are quiescent. Never copy live SQLite `.sqlite` + `-wal` + `-shm` files while writers are active.
- **Portable export & import**:
  ```bash
  pmgr export --format jsonl > project-statuses.jsonl
  env -u PMGR_REMOTE_URL PMGR_DB_PATH=/absolute/path/restored.sqlite pmgr import project-statuses.jsonl
  # Same explicit target with --file:
  env -u PMGR_REMOTE_URL PMGR_DB_PATH=/absolute/path/restored.sqlite pmgr import --file project-statuses.jsonl --json
  ```
  Exports order entries oldest-to-newest and omit internal numeric `id`s (emitting v2–v5 bundles depending on whether Todos/refs are present; exports with Todos use v5, which requires `startAt`/`dueAt`/`content` keys even when null). `import` accepts legacy objects/arrays/JSONL and v2–v5 bundles, validates every record first, rejects unknown fields/conflicts/dangling or cross-project refs, and applies the whole file atomically in one transaction. Re-importing an identical bundle is idempotent. Restore into a fresh database; independently migrated legacy copies can have different UUIDs, and divergent records or event chains are rejected.
  > [!WARNING]
  > Before writing Todo scheduling/content metadata against a persistent ledger, back up, upgrade/build the new code, and restart all writers and dashboards. An older build (`< 0.5.3`) can open a migrated database but omit `startAt`/`dueAt`/`content` from its export—do not treat an old-build export as a complete backup.

#### Read-only guard & `pmgr migrate`

Read-only CLI commands (`next`, `current`, `todos`, `projects`, `list`, `history`, `at`, `export`) open file-backed databases with `readonly: true, fileMustExist: true` without creating missing ledgers or running migrations. Missing, empty (0-byte), incomplete-schema, unmigrated (`< 6`), or newer (`> 6`) ledger errors identify the resolved path (and path source for missing/empty files). SQLite WAL mode may still require access to WAL/SHM sidecar files or permission to create them in the parent directory.

Upgrade an older existing ledger in place without adding business records:

```bash
pmgr migrate --json
```

### Command summary

| Command             | Purpose                                               | Key options                                                                                                                                                                                                                      |
| ------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `add`               | Append a status snapshot (and optional Todo pins)     | `--project`, `--summary`, `--status`, `--progress`, `--next`, `--next-todo`, `--done-todo`, `--cancel-todo`, `--replace-next`, `--completes`, `--blocker`, `--decision`, `--tag`, `--at`, `--source`, `--external-ref`, `--json` |
| `current`           | Show latest status and open work per project          | `--project`, `--json`                                                                                                                                                                                                            |
| `next`              | Canonical daily checklist of open work (pinned first) | `--project`, `--json`                                                                                                                                                                                                            |
| `todos`             | List Todos                                            | `--project`, `--status open\|completed\|cancelled`, `--json`                                                                                                                                                                     |
| `todo-add`          | Create an independent, timed, or detailed Todo        | `--title`, `--project`, `--entry`, `--start-at`, `--due-at`, `--content`, `--json`                                                                                                                                               |
| `todo-update`       | Edit Todo title, content, schedule, status, project   | `--uid`, `--title`, `--content`, `--start-at`, `--due-at`, `--clear-*`, `--status`, `--project`, `--json`                                                                                                                        |
| `todo-convert`      | Convert legacy `nextSteps` strings into Todos         | `--entry` + `--index`, `--project`, `--all`, `--json`                                                                                                                                                                            |
| `projects` / `list` | List or fuzzy-search projects                         | `--query`, `--json`                                                                                                                                                                                                              |
| `set-project`       | Set or clear project display name, description, notes | `--project`, `--display-name`, `--description`, `--notes`, `--clear-description`, `--clear-notes`, `--json`                                                                                                                      |
| `history`           | Show status history, newest first                     | `--project`, `--since`, `--until`, `--limit`, `--offset`, `--json`                                                                                                                                                               |
| `at`                | Show stored snapshot at or before a timestamp         | `--project`, `--at`, `--json`                                                                                                                                                                                                    |
| `complete`          | Link a completed activity to an existing follow-up    | `--entry`, `--by`, `--reason`, `--source`, `--json`                                                                                                                                                                              |
| `revoke-completion` | Append a revocation for a completion link             | `--entry`, `--by`, `--reason`, `--source`, `--json`                                                                                                                                                                              |
| `import`            | Atomically import JSON/JSONL records or bundles       | `<file>` or `--file`, `--json`                                                                                                                                                                                                   |
| `export`            | Export portable entries, completions, and Todos       | `--project`, `--format json\|jsonl`                                                                                                                                                                                              |
| `migrate`           | Apply pending schema migrations to an existing ledger | `--json`                                                                                                                                                                                                                         |
| `serve`             | Start local Web Dashboard & REST API                  | `--port`, `--host`, `--open`, `--no-open`, `--json`                                                                                                                                                                              |
| `mcp`               | Start MCP server (`--stdio` / `--http`) or `--remote` | `--stdio`, `--http`, `--remote <url>`, `--host`, `--port`, `--init`, `--json`                                                                                                                                                    |

## Use with AI Agents

### Option A: Agent Skill + CLI (Recommended for shell-capable agents)

Shell-capable agents (Codex, Claude Code, Antigravity, etc.) work best by calling the `pmgr` CLI directly—no per-client MCP registration needed.

Installation has **two separate steps**:

1. Install the `pmgr` CLI executable (`npm install --global project-mgr` for `0.7.0+`, or build from source).
2. Install the Agent Skill instructions using the [skills CLI](https://skills.sh/docs/cli) (`npx skills add` installs **only** the `SKILL.md` instructions, not the `pmgr` binary):
   ```bash
   npx skills add deanplus/project-manager
   ```

Restart or reload your agent after installation. Invoke it with `$project-mgr` (Codex) or your agent's skill picker, followed by normal language:

```text
Use $project-mgr to show the current status and open work for my-project.

Use $project-mgr to record this update for my-project: active; finished the API
refactor; next, add integration tests.
```

**Why `SKILL.md` prohibits unauthorized `npx` fallbacks**: Unattended `npx --yes` downloads can silently switch CLI versions (for example falling back to an older `<= 0.6.0` build that ignores `config.env` and `PMGR_REMOTE_URL`), fail inside offline/sandboxed shells while resolving the native `better-sqlite3` addon, or trigger unintended future schema migrations. When `pmgr` is missing or lacks a capability, the agent asks you whether to install/upgrade or explicitly authorize a one-off `npx` run, and checks `<exact-command> --help` on the actual binary before operating. See [skills/project-mgr/SKILL.md](skills/project-mgr/SKILL.md).

### Option B: Shared LAN / Remote Ledger

To keep one authoritative SQLite ledger on a LAN host (for example, a Mac mini) and access it from other machines:

#### 1. Start the Streamable HTTP MCP server on the ledger host (`pmgr mcp --http`)

Available in npm `0.6.0` and later:

```bash
# Generate a literal random token (Node --env-file does not run shell substitution)
openssl rand -hex 32

# Save to a 0600 env file on the host (e.g. ~/.config/project-mgr/mcp.env):
# PMGR_DB_PATH=/Users/<user>/.local/share/project-mgr/project-mgr.sqlite
# PMGR_MCP_HOST=192.168.x.x
# PMGR_MCP_PORT=3100
# PMGR_MCP_TOKEN=<literal-64-hex-token>

/absolute/path/to/node --env-file=/Users/<user>/.config/project-mgr/mcp.env \
  /absolute/path/to/project-mgr/dist/cli.js mcp --http
# Pass --init only when intentionally creating a brand-new ledger.
```

Security and protocol contract:

- **Default bind**: `127.0.0.1:3100` (`--host` / `PMGR_MCP_HOST`, `--port` / `PMGR_MCP_PORT`). Non-loopback bindings fail closed unless `PMGR_MCP_TOKEN` has at least 32 printable non-whitespace ASCII characters and `PMGR_DB_PATH` is a file-backed database (not `:memory:`). Static Bearer token authentication is a private-deployment convention (not MCP OAuth 2.1); use plaintext HTTP only on a trusted private LAN or behind TLS/Tailscale.
- **Endpoints & protocol**: Exposes `POST /mcp`, `DELETE /mcp`, and lightweight `GET /health` (`SELECT 1` liveness with no DB metadata). Negotiates Streamable HTTP versions `2025-11-25`, `2025-06-18`, and `2025-03-26` (`2024-11-05` is stdio-only). `GET /mcp` returns `405` (`Allow: POST, DELETE`), and browser `Origin` headers on `/mcp` return `403`.

#### 2. Connect client machines via Native CLI remote mode

> [!IMPORTANT]
> **Availability**: Native CLI remote mode (`config.env` / `PMGR_REMOTE_URL`) requires **`project-mgr` 0.7.0+** (or a source build via `pnpm install --frozen-lockfile && pnpm build`). Older releases (`<= 0.6.0`) ignore `config.env`, `PMGR_CONFIG_PATH`, and `PMGR_REMOTE_URL`. Before running remote or config-selected ledger commands, always verify that `<exact-command> --help` lists **both** `PMGR_REMOTE_URL` and `PMGR_CONFIG_PATH`.

With a remote-capable build, all 13 standard commands (`current`, `history`, `next`, `todos`, `projects`/`list`, `at`, `set-project`, `add`, `todo-add`, `todo-update`, `todo-convert`, `complete`, `revoke-completion`) talk directly to `pmgr mcp --http` with one config file and no per-client MCP registration.

Create a new `0600` config file at `~/.config/project-mgr/config.env` (overrideable via `PMGR_CONFIG_PATH`). If a config already exists, review the intended target and set its permissions to `0600` before editing it; `umask` alone does not change an existing file's mode.

```bash
(umask 077
mkdir -p ~/.config/project-mgr &&
set -C &&
cat > ~/.config/project-mgr/config.env <<'EOF'
PMGR_REMOTE_URL=http://192.168.x.x:3100/mcp
PMGR_MCP_TOKEN=<literal-64-hex-token>
EOF
)
```

You can alternatively point `config.env` to a local SQLite file with an absolute `PMGR_DB_PATH=/absolute/path/to/project-mgr.sqlite`, or override per-command via environment variables (`PMGR_DB_PATH` for local SQLite, or `PMGR_REMOTE_URL` + `PMGR_MCP_TOKEN` for remote).

Rules and boundaries:

- **Precedence & strict credential binding**: Setting both `PMGR_DB_PATH` and `PMGR_REMOTE_URL` fails closed. Explicit `PMGR_DB_PATH` bypasses `config.env` and `PMGR_CONFIG_PATH` (keeping isolated test runs deterministic). `PMGR_REMOTE_URL` and `PMGR_MCP_TOKEN` are strictly bound to the same source (`config.env` never attaches an ambient `PMGR_MCP_TOKEN`, and env `PMGR_REMOTE_URL` never reads a token from `config.env`).
- **Config loading & permissions**: Always protect `config.env` with `chmod 600` and use plaintext HTTP only on a trusted private LAN or behind TLS/Tailscale. At runtime, the loader enforces fail-closed structural checks (must be a regular file, `<= 64 KiB`, valid UTF-8, only allowed keys `PMGR_REMOTE_URL`, `PMGR_MCP_TOKEN`, `PMGR_MCP_MAX_RESPONSE_BYTES`, `PMGR_DB_PATH`, no duplicate or unknown keys, no relative `PMGR_DB_PATH`, and dangling symlinks at default `config.env` fail closed); note that POSIX file mode bits are not rejected at runtime.
- **No automatic write retries**: Each remote CLI command opens a short-lived MCP session, runs the tool call once, validates required response fields, and attempts `DELETE` cleanup in `finally`. Pre-execution rejections (`401`/`403`/`413`/validation errors) fail cleanly; post-dispatch transport/timeout/`5xx`/malformed errors on writes report an uncertain write outcome without retrying.
- **Remote boundaries**: `add --description` and `add --notes` are rejected in remote mode (use `pmgr set-project` separately; the metadata and snapshot writes are separate transactions). Optional remote `--project` filters apply canonical slug validation, and request bodies are bounded by the server's 128 KiB MCP limit. Host-local commands (`import`, `export`, `migrate`, `serve`) fail closed in remote mode; run them on the ledger host or set `PMGR_DB_PATH` with `PMGR_REMOTE_URL` unset. `pmgr --help`, `pmgr --version`, and `pmgr mcp` do not read `config.env`; for `pmgr mcp --stdio` or `--http`, explicitly set the host's `PMGR_DB_PATH`.

### Option C: Desktop GUI clients without shell access (`pmgr mcp`)

For sandboxed desktop clients that cannot run local CLI commands (such as macOS Gemini App: **Custom > Connected Apps > + Custom > Local MCP**):

- **Local stdio MCP (`pmgr mcp --stdio`)** on the ledger host:
  ```bash
  # Env: PMGR_DB_PATH=/absolute/path/to/project-mgr.sqlite
  /absolute/path/to/node /absolute/path/to/project-mgr/dist/cli.js mcp --stdio
  ```
  Set `PMGR_DB_PATH` explicitly so redirected `$HOME` directories cannot pick the wrong ledger. `pmgr mcp` fails closed if the DB is missing or needs migration unless `--init` is passed for a brand-new ledger. All 14 MCP tools reuse the same domain and SQLite transactions (`add_status` requires explicit `status` and returns `{ entry, inserted }`).
- **Remote stdio-to-HTTP bridge (`pmgr mcp --remote <url>`)** from another machine (no local SQLite DB opened):
  ```bash
  # Env: PMGR_MCP_TOKEN=<literal-token> (optional PMGR_MCP_MAX_RESPONSE_BYTES, default 16 MiB)
  /absolute/path/to/node /absolute/path/to/project-mgr/dist/cli.js mcp --remote http://192.168.x.x:3100/mcp
  ```
  Targets JSON-response Streamable HTTP (`pmgr mcp --http`, not SSE-streaming servers), disables redirects, validates JSON-RPC 2.0 envelopes strictly, and transparently recovers once from server-confirmed `404` expired-session responses (never auto-retrying timeouts or `5xx`).

## Build from Source & Development

Requires **Node.js 22+** and **pnpm 10.30.2**.

```bash
pnpm install --frozen-lockfile
pnpm build
```

For optional local development settings, `.env_sample` provides a database path and dashboard port example. Copy it to `.env` only if you do not already have one; `.env` is ignored by Git. `pnpm start` (built `dist/cli.js`) and `pnpm pmgr` (TypeScript via `tsx`) load the root `.env`, with existing shell environment variables taking precedence. Use literal absolute paths in `.env` (`~` and `$HOME` are not expanded).

```bash
pnpm start --help
pnpm pmgr --help
```

### Verification scripts

```bash
pnpm typecheck
pnpm lint
pnpm format-check
pnpm test
pnpm coverage
pnpm build
```

Automated tests use isolated in-memory or temporary SQLite databases and clear ambient remote/config env vars via `test/setup-env.ts`. `PMGR_DB_PATH=:memory:` works for a single command but does not persist across separate CLI invocations.

For internal storage design, migrations 1–6, portable bundle formats (v2–v5), carry semantics, and known fixed-UID retry limitations (L2/L3), see the [Architecture document](https://github.com/deanplus/project-manager/blob/main/docs/architecture.md) (local path `docs/architecture.md` in a source checkout).
