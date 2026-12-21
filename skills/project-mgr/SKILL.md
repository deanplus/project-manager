---
name: project-mgr
description: Manage project status and Todos with the project-mgr CLI (local SQLite or remote HTTP server via config). Use when an AI agent needs to append a project status snapshot, manage mutable project metadata or Todos, list or fuzzy-search projects, start the local Web Dashboard, import/export portable status records, or query current or historical project state. When one effort contains multiple sub-projects, ask whether they share one project name or should be distinguished with tags.
---

# project-mgr

## Interface selection (CLI-first vs. MCP)

1. **CLI mode (`pmgr`, primary for all shell-capable agents — local or remote)**: Prefer an installed `pmgr` CLI regardless of whether the authoritative ledger is on this machine or on a remote host (such as a Mac mini running `pmgr mcp --http`).
   - Locate `pmgr` with `command -v pmgr` and inspect the **exact** command's help (`<cmd> --help`) without opening the ledger. Before using a remote ledger or relying on a config file to select a local or remote ledger, require both `PMGR_REMOTE_URL` and `PMGR_CONFIG_PATH` in that executable's help output (never rely on a version string alone or another binary's `--help`). Older `<= 0.6.0` builds ignore these settings, including local paths in `config.env`; if the capability is missing, stop and report that `project-mgr` 0.7.0+ (or a remote-capable build) is required before running ledger commands. An explicitly selected local `PMGR_DB_PATH` with `PMGR_REMOTE_URL` unset works on `0.6.0`.
   - **Target resolution** (for all 13 standard read/write commands, plus the `list` alias):
     1. Explicit environment override: `PMGR_DB_PATH` (local SQLite, ignores `config.env`) or `PMGR_REMOTE_URL` (remote `pmgr mcp --http` endpoint, paired strictly with `PMGR_MCP_TOKEN` from the environment). Setting both `PMGR_DB_PATH` and `PMGR_REMOTE_URL` fails closed.
     2. Central config file: `~/.config/project-mgr/config.env` (`chmod 600`, overrideable via `PMGR_CONFIG_PATH`). Supports `PMGR_REMOTE_URL` + `PMGR_MCP_TOKEN` (and optional `PMGR_MCP_MAX_RESPONSE_BYTES`) for remote mode, or an absolute `PMGR_DB_PATH` for local mode. URL and token are strictly bound to the same source (`config.env` never borrows an ambient `PMGR_MCP_TOKEN`, and env `PMGR_REMOTE_URL` never borrows a token from `config.env`).
     3. Default local SQLite: `~/.local/share/project-mgr/project-mgr.sqlite` when no env override or config file selects another target.
   - **Remote mode boundaries**: `add --description` and `add --notes` are rejected in remote mode (use `pmgr set-project` separately; these are separate transactions). Host-local ledger commands (`import`, `export`, `migrate`, `serve`) fail closed in remote mode; run them on the ledger host or target a local SQLite file with `PMGR_DB_PATH` and `PMGR_REMOTE_URL` unset.
   - In a source checkout, use `pnpm pmgr` only when local dependencies are already installed and the package manager is available without downloading it.
2. **MCP mode (for clients without shell/CLI access)**: In sandboxed desktop clients that cannot run local CLI commands (such as macOS Gemini App), use the connected `project-mgr` MCP tools (`list_projects`, `get_current`, `list_open_work`, `list_todos`, `get_history`, `get_status_at`, `get_entry`, `set_project`, `add_status`, `create_todo`, `update_todo`, `convert_next_step`, `complete_entry`, `revoke_completion`).
   - Quick CLI-to-MCP mapping: `pmgr next` → `list_open_work`, `pmgr current` → `get_current`, `pmgr projects`/`list` → `list_projects`, `pmgr todos` → `list_todos`, `pmgr history` → `get_history`, `pmgr at` → `get_status_at`, `pmgr set-project` → `set_project`, `pmgr add` → `add_status`, `pmgr todo-add` → `create_todo`, `pmgr todo-update` → `update_todo`, `pmgr todo-convert` → `convert_next_step`, `pmgr complete` → `complete_entry`, `pmgr revoke-completion` → `revoke_completion`.
   - Apply the exact same reconcile-before-write workflow (`list_open_work` → `add_status` → `list_open_work`) and conservative uncertain-outcome recovery (`get_current` + `list_todos` + complete paged `get_history`) via MCP tools.

Do not perform unauthorized dependency installs, upgrades, silent version switching, or unattended `npx` / `npm exec` fallbacks. If no suitable installed CLI is available (or it lacks a required capability), stop and ask the user whether to install/upgrade (`npm install --global project-mgr` for released features, or build from a source revision with the needed capability) or explicitly authorize a one-off `npx --yes --package project-mgr pmgr ...` run. Once the user explicitly authorizes an install or one-off `npx` run, do not re-prompt; still verify the exact invoked command's `--help` capabilities and target ledger before running ledger commands.

Completion links and version-2 exports require project-mgr 0.3.0 or later. Native CLI remote mode (`config.env` / `PMGR_REMOTE_URL`) requires project-mgr 0.7.0 or later (verified via `<cmd> --help`). This skill is updated through Git and has no independent release version.

## Database & remote target safety

- Check whether `PMGR_DB_PATH`, `PMGR_REMOTE_URL`, or `PMGR_CONFIG_PATH` is set in the shell environment before operating so an inherited override does not silently redirect commands to the wrong ledger. Stop on simultaneous `PMGR_DB_PATH` and `PMGR_REMOTE_URL`, including on older builds. If neither selects a target, check for an explicit `PMGR_CONFIG_PATH` or the existence of the default `~/.config/project-mgr/config.env` (including a symlink) without reading its contents. Require config capability if either is present; a capable `pmgr` otherwise uses `~/.local/share/project-mgr/project-mgr.sqlite`.
- For exploratory or test work, set `PMGR_DB_PATH` to a dedicated absolute SQLite path (and ensure `PMGR_REMOTE_URL` is unset) for every command; explicit `PMGR_DB_PATH` bypasses `~/.config/project-mgr/config.env`. Do not use `:memory:` when more than one CLI invocation must share data.
- In remote mode, `pmgr` never auto-retries a dispatched write (`add`, `set-project`, `todo-add`, `todo-update`, `todo-convert`, `complete`, `revoke-completion`). If an error reports an uncertain write outcome, read back `pmgr current`, `pmgr todos` / `pmgr next`, and complete paged `pmgr history` before retrying.
- Never read, print, or commit `~/.config/project-mgr/config.env`, `PMGR_MCP_TOKEN`, or `.env` secrets. Keep `config.env` mode `0600` (a security recommendation; the loader checks structure but does not enforce mode bits) and use plaintext HTTP only on a trusted private LAN or behind TLS/Tailscale.
- Read-only CLI commands (`next`, `current`, `todos`, `projects`, `list`, `history`, `at`, `export`) open file-backed databases in SQLite read-only mode (`readonly: true, fileMustExist: true`) without creating a missing ledger or running migrations. Missing, empty (0 bytes), and older schema version (< 6) errors identify the resolved path. Missing and empty file errors also identify the path source (`PMGR_DB_PATH` or default `$HOME`). SQLite databases in WAL mode may require access to existing WAL/shared-memory sidecar files or permission to create them in the parent directory, even for read-only queries. Run `pmgr migrate` with write access to upgrade an existing older ledger without adding business records. Write commands still require write access to the database file and its parent directory.
- On a permission or read-only database error, report the command, resolved database path, and error without exposing credentials. Use the environment's approved permission mechanism when available; otherwise report the blocked operation. Do not reinstall the CLI, change permissions, or silently switch to another database to work around the error. Change the ledger location only when the user requests it.
- Query before writing. `add` appends a snapshot; it does not edit the previous one. Read back the affected state after writing and report success only when verified. If a write's outcome is uncertain, query before retrying to avoid duplicates.
- **Bootstrapping a confirmed brand-new local ledger**: Because read-only commands (`next`, `current`, etc.) fail closed when a local SQLite file does not exist yet, if the user explicitly asks to initialize a brand-new local SQLite ledger (not an existing or remote ledger) and pre-write `pmgr next` / `pmgr current` fails specifically with the missing-file error at that confirmed local path, skip the pre-write read, initialize directly with `set-project` / `add`, and read back afterward. Keep strict stop-and-report handling for permission errors, empty (0-byte), corrupt, unmigrated (`< 6`), or newer (`> 6`) databases, and any remote connection error.
- Set `--source agent` for agent-authored updates. Use `--external-ref` only when a stable idempotency key is available.
- Explicitly pass `--status` on every `add`, and include `status` in every agent-authored import entry. The CLI defaults to `completed`; do not rely on that default. Choose the status from the evidence and inspect the current snapshot when unclear. `--status` is the project's status: the latest snapshot supplies `current.status`, and open Todos do not keep or restore `active`. Report a finished milestone in `--summary` / `--progress` and keep `active` while project work continues; use `completed` only with evidence that the whole project is complete. If the status remains uncertain, clarify before writing.
- If the project is not yet in the ledger database, initialize its metadata with `set-project`. Backfill only milestones supported by verifiable Git commits, dated documents, or historical records, and include the evidence reference in `--progress`. Use historical `--at` timestamps only when supported by that evidence; a commit timestamp proves a commit, not a deployment. There is no required number of entries. Never invent milestones or dates; when evidence is unavailable, skip backfill and append only the current known status.
- If one effort contains multiple sub-projects and the user has not already chosen how to identify them, ask before writing. See "Multiple sub-projects".

## Metadata vs. status entries

- **Project notes (`--notes`)**: Reserved for persistent, medium-to-long-term project context (e.g., architectural constraints, permanent tech stack choices, long-term goals, or critical environment caveats).
  - Manage notes via `set-project --project <name> --notes "..."`.
  - **Do NOT** put transient progress, session logs, or one-off status messages into `--notes`.
  - Avoid passing `--notes` during routine `add` commands to prevent accidentally overwriting long-term project notes.
- **Project description (`--description`)**: A high-level, stable summary of the project's purpose.
- **Status snapshots (`add`)**: Use `--summary` (concise milestone headline), `--progress` (work done, evidence, and watch/check context, including what was not verified), `--next` (concrete actions only; see "Actions vs. watch items"), `--blocker` (current obstacles that stop an action), `--decision`, and repeatable `--tag` for transactional, append-only updates.

## Multiple sub-projects

One repository or effort may contain several sub-projects, such as separate packages, apps, services, or contracts. `--project` is the ledger identity: current status, history, and completion links all belong to that slug. `--tag` is a repeatable label on a single status snapshot. Tags do not create a project, a separate current status, or a separate completion history. `projects` / `list --query` can match tags on the latest snapshot.

When several sub-projects are in scope and the user has not already chosen how to identify them, ask before the first write. Do not decide silently. Do not create a separate project slug per sub-project unless the user explicitly asks for separate ledger projects.

Offer these two choices:

1. **Share one project name.** Append every sub-project to the same `--project`. Use this when the user wants one current status and one history for the whole effort. Do not add sub-project tags unless the user also asks for them.
2. **Distinguish sub-projects with tags.** Keep that same `--project`, and pass repeatable `--tag` values naming the sub-project this snapshot covers, for example `--project acme --tag web`. Reuse the same tag on later updates for that sub-project. A tag describes that snapshot only; older snapshots keep the tags they were written with. Search with `pmgr list --query web --json`. Completion links still apply to the whole project, so link an earlier entry only when this update resolves all of that entry's commitments.

Follow a choice the user already recorded. Do not store the choice in `--notes` unless the user asks; notes are long-term project context, and `set-project --notes` replaces them.

## Operations

Prefer `--json` for data that must be interpreted or reported programmatically.

```bash
# Set, update, or clear project metadata (description, notes, display name).
pmgr set-project --project my-project --description "Project summary" --notes "Internal notes" --json
pmgr set-project --project my-project --clear-description --clear-notes --json

# List all projects or fuzzy search across project names, descriptions, notes, status summaries, and tags.
pmgr projects --json
pmgr list --query "keyword" --json

# Start the local Web Dashboard & REST API server.
pmgr serve --port 3000 --no-open --json

# Record a completed milestone while the project remains active.
# Inspect open work before every add. Existing open pins carry automatically.
pmgr next --project my-project --json
# Use --next for new actions; exact prior open titles reuse their Todo UID.
pmgr add --project my-project --status active --summary "Implemented the CLI" \
  --progress "Tests pass" --next "Publish the package" --source agent --json
pmgr next --project my-project --json

# Same project, with a tag naming the sub-project this snapshot covers.
pmgr add --project acme --status active --summary "Shipped the web dashboard" \
  --tag web --source agent --json

# Query current state, history, or state at a time.
pmgr current --project my-project --json
pmgr history --project my-project --limit 20 --json
pmgr history --limit 20 --json
pmgr at --project my-project --at 2026-08-03T12:00:00+08:00 --json

# Import validated JSON/JSONL, or export portable records.
pmgr import statuses.jsonl --json
pmgr export --project my-project --format jsonl > statuses.jsonl
```

Use `PMGR_DB_PATH=/absolute/path/test.sqlite pmgr ...` to isolate a manual test database. Import validates and writes the entire batch within one transaction; export output can be imported directly.

## Complete predecessor activities

Before recording follow-up work, inspect `history --project <name> --json`, including the original `status`, `effectiveStatus`, and `completedBy` evidence. Do not interpret a missing completion link as unfinished work. Inspect older pages with `--offset` when needed.

When this update resolves all commitments of earlier entries (including blockers and next steps), pass repeatable `--completes <id-or-uid>` to `add`. One follow-up may complete several entries. For partial progress, describe the remaining work and do not link. A commit/deployment is sufficient only when it resolves all the targeted entry's commitments.

Use `complete --entry <id-or-uid> --by <id-or-uid> --source agent` for an existing follow-up. Use `revoke-completion --entry <id-or-uid> --by <id-or-uid> --reason "..." --source agent` to correct a mistaken link. Links require the same project and strictly increasing occurrence times. Query the affected history afterward to verify effective completion. Do not bulk-close old entries without evidence.

## Actions vs. watch items

A Todo is concrete work. Before writing `--next`, ask: **"If someone were free right now, could they start this and finish it by working on it?"**

| Kind         | Test result                                                | Example                                                                                                             | Where it goes                                                                                                                                                          |
| ------------ | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Action       | Yes                                                        | "Add backoff to the fetch retry"                                                                                    | `--next` (a Todo)                                                                                                                                                      |
| Timed action | Yes, at a known time                                       | "Renew the API quota"                                                                                               | `todo-add --due-at <ISO-time>`, then `add --next-todo <uid>`; keep time out of the title                                                                               |
| Watch        | No; waits on a sample, an external event, or a time window | "Wait for the first large-crash sample"                                                                             | Repo `todo.md` (gate and evidence) and a scheduled task when there is a check time; mention it in `--progress` (topic, gate, next check time, timer id, evidence link) |
| Disclaimer   | Not concrete work (status caveat)                          | "Local commit not pushed to origin/main", "Awaiting deploy / approval", "Production deploy not verified this round" | `--progress` only; do **not** create `--next` or `todo-add`                                                                                                            |

- **Keep unpushed commits, awaiting-deploy states, and similar caveats in `--progress` only.** Items like unpushed local commits ("push on demand"), waiting for deployment/release, awaiting user approval/acceptance, or round-level caveats ("not verified this round") belong in the current snapshot's `--progress`—do **not** add them to `--next` or create a Todo (`todo-add`). Only create a Todo once the user explicitly commits to executing the push or deployment as concrete work.
- A watch becomes an action when its gate fires; the agent that observes it then writes the action with `--next`.
- `--blocker` is for something that stops an action. A watch is not a blocker unless it stops a named action.
- Do not add `--next` items that restate this snapshot's own accomplishment, such as "finish upgrading X" on a snapshot reporting that X was upgraded.

Each item has one owner. Do not copy it to every surface:

| Surface        | Owns                                                                                                         |
| -------------- | ------------------------------------------------------------------------------------------------------------ |
| Repo `todo.md` | The repo's detailed backlog and watch items: gates, evidence, acceptance criteria                            |
| Scheduled task | When a check runs                                                                                            |
| project-mgr    | The project's current actions: short titles, at most about 5 pins, linking to detail instead of repeating it |

## Timed actions and edits

- Use `todo-add --title "<action>" --due-at <ISO-time> [--start-at <ISO-time>]`, then pin the returned UID with `add --next-todo`. Keep dates out of new titles; do not automatically rewrite existing titles.
- `startAt` is an optional planned start; due is independently optional. Both default to null, without inferred dates. Use seconds and an explicit timezone; output is UTC. When both exist, start must not exceed due. Neither field asserts that work started.
- A new deadline for the same deliverable/occurrence, including a deliberate reschedule, uses in-place `todo-update --due-at`, optionally followed by `add --progress` with the reason; supersede (cancel + new + pin) only when the deliverable, occurrence, or scope changes; separate renewals remain independent Todos. Creation and the final `add` are separate transactions; use the staging recovery below.
- `todo-update` writes no snapshot or audit record. If evidence or old wording matters, follow with `add --progress`; the edit and evidence write are not atomic. Refs-format history resolves the edited title and does not retain old wording.
- Start/due never turn a watch into an action and due triggers no reminder. Gates stay in owning records; check times belong to scheduled tasks.
- Keep `--content` brief; long details belong in the repository `todo.md` or an equivalent owning record.
- `--content` accepts multiline plain text up to 8,000 code units. Blank domain/HTTP values and whitespace-only CLI content become null; `--content ""` is an error. Use `--clear-content`, `--clear-start-at`, or `--clear-due-at` to clear. Omitted fields stay unchanged; clear/value pairs conflict. Values starting with `--` are unsupported. Todos have no `--source` or author field.
- `next`, `current`, and `todos` text append a due suffix when dated. JSON exposes start/due/content; dashboard controls are unchanged. HTTP bodies remain limited to 32 KiB, including JSON escaping.
- Migration 6 adds nullable `start_at`, `due_at`, and `content`. Portable v5 requires all three metadata keys (null allowed), normalizes before conflict checks, and preserves source/index/UID validation. Back up, run `pnpm build` for a checkout, and restart all dashboard/writer processes before writing metadata; an old-build export can silently omit metadata and is not a complete backup.

## Daily open-work checklist

Use `pmgr next --json` as the canonical daily checklist. Do not combine
`nextSteps`, `nextTodos`, and `todos` by hand. Close flags (`--done-todo <uid>`,
`--cancel-todo <uid>`) are repeatable and atomic with `add`. Unpinned Todos
remain visible as backlog. Never cancel older or similar work automatically.

### Reconcile before every add

1. Run `pmgr next --project P --json`.
2. For each action being written, find **candidates**: open items on the same topic. Topic only finds candidates; decide each one:
   - **Duplicate** (same deliverable or same occurrence) → keep the existing UID; do not create a new Todo.
   - **Superseded** (deliverable, occurrence, or scope changed; deadline-only changes keep the UID) → `--cancel-todo <old>` plus the new action in the same `add`; state the evidence in `--progress`.
   - **Independent** (for example "implement X" and "test X", or two separate renewals) → leave it open.
   - Finished → `--done-todo <uid>` with evidence for every commitment in its title.
3. Reconcile only the commitments this write touches. Report suspected duplicates or watches on other topics in your reply and in `--progress`; do not close them.
4. After the write, run `pmgr next --project P --json`: each kept or new open commitment appears once, and each completed or cancelled UID is absent. Confirm their final status with `pmgr todos --project P --json` when needed.

`add` rejects `--next` together with `--next-todo`. Use these forms:

| Situation                                     | Command                                                                                                                                                                      |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Keep a pinned item                            | Nothing; carry mode keeps it                                                                                                                                                 |
| Pin an existing unpinned item, no new work    | `add --next-todo <uid>`                                                                                                                                                      |
| New actions only                              | `add --next "<title>"`; check the returned UIDs, because an exact title reuses an open Todo                                                                                  |
| Keep or pin an existing item and add new work | 1. `todo-add --project P --title "<new>" --json` for each new action; record each returned UID. 2. One `add --next-todo <existing> --next-todo <new> [--cancel-todo <old>]`. |
| Reuse by exact title in a `--next` write      | Only when exactly one open item of P has that title; otherwise use the `todo-add` form                                                                                       |

**Failure recovery for the `todo-add` form.** These commands are not atomic
together: each `todo-add` commits on its own, and `add` commits before it prints
its result, so a reported failure can follow a committed write. A staged Todo
belongs to this attempt only when its UID came from this attempt's successful
`todo-add` output; a title or creation-time match is a lead, never permission to
cancel or adopt it. After any failure or uncertain outcome, before retrying or
cleaning up:

1. Read `pmgr current --project P --json`, `pmgr todos --project P --json`, and
   the complete history: page `pmgr history --project P --limit 100 --offset <n> --json`
   until a page has fewer than 100 rows. Do not use `--since`; snapshots can be
   backdated with `--at`. A partial window cannot prove that something is absent.
2. If some snapshot has this write's summary and the staged UIDs in
   `nextTodoUids`, the write committed: keep every staged Todo and do not retry.
3. Otherwise, a staged Todo may be cancelled (`todo-update --uid <uid> --status cancelled`)
   or reused in a retry only when its UID was recorded from this attempt and no
   snapshot in the complete history lists it. A reference in any snapshot, even
   one later unpinned, means another write adopted it: keep it. Being unpinned
   now is not proof.
4. If staging failed partway, handle only the recorded UIDs; re-plan before
   running the final `add` with an incomplete set.
5. If the state or the complete history cannot be read, or a `todo-add` output
   was lost, change nothing for the affected Todos and report the incomplete
   operation with the known UIDs and any title matches.

### Retiring a watch Todo

Older Todos may hold watches or disclaimers. When your write touches that topic,
retire one with `--cancel-todo` only when:

1. every gate it still carries is recorded, with its evidence link, in the repo
   `todo.md` or another owning record (a Todo bundling several gates needs each one covered);
2. any check time it promises exists as a scheduled task, identified by name or
   id and verified per that tool's rules; and
3. the `add` names those destinations and the timer in `--progress`.

Otherwise keep it open and report the incomplete handoff. Retiring a watch never
claims its gate passed. Watches on topics you are not touching are left alone
and reported for triage with the user.

CLI behavior change: plain `add` keeps open pins instead of clearing them;
`--next` appends. Exact trimmed, case-sensitive titles reuse an existing open
Todo of the same project, or an unassigned Todo already pinned on it, preferring
a pin, then the oldest by creation time and UID. Its provenance stays unchanged. Duplicate new titles in one write still
create separate Todos. Do not combine `--next` and `--next-todo`.
`--replace-next` only replaces pins (or clears them with no next work); it does
not close Todos. The domain API defaults to replace; imports remain strict.

Legacy strings appear as `legacy-step` items until explicitly converted with
`pmgr todo-convert --project P --json`, or `--entry <id-or-uid> --index <n>`.
`--all` converts every current legacy source only when the user requests it;
back up first on the ledger host using `sqlite3 -readonly "$DB" ".backup '$BACKUP'"` for a complete backup (including project metadata), with `$DB` explicitly confirmed as the intended ledger and `$BACKUP` a new file. Proceed only after the backup succeeds, and ensure conversion targets that same ledger. `pmgr export --format json` is optional and portable; it omits project metadata and metadata-only projects. Conversion is
idempotent and appends no snapshot. A plain `add` preserves partially converted
legacy strings; new next work requires conversion or `--replace-next`.
Once fully converted, the next carry-mode `add` pins the open converted Todos
in index order.

`current --json` adds live `openWork`, and text `current` marks pinned work.
Raw `nextSteps`, `nextTodoUids`, and `nextTodos` retain their existing meaning.
`history`, `at`, and `getEntry` do not gain `openWork`; `at` does not resolve
live Todo status. Project current state still comes from the latest snapshot.
Export emits version 5 whenever Todos are present, including null metadata; without Todos, existing version 2/3/4 selection remains. Import/export never carries, reuses, or closes work.

## MCP server modes (`pmgr mcp`)

`pmgr mcp` supports three mutually exclusive transport modes:

1. **Local stdio server (`pmgr mcp [--stdio] [--init]`)** — for sandboxed desktop clients running on the ledger host (e.g., macOS Gemini App **Custom > Connected Apps > + Custom > Local MCP**):
   - **Command**: absolute path to Node.js 22+
   - **Args**: `["/absolute/path/to/project-mgr/dist/cli.js", "mcp", "--stdio"]`
   - **Env**: `PMGR_DB_PATH=/absolute/path/to/project-mgr.sqlite`
2. **Streamable HTTP server (`pmgr mcp --http [--host <addr>] [--port <n>] [--init] [--json]`)** — for hosting a single authoritative ledger on a LAN server (default `127.0.0.1:3100`, endpoints `POST /mcp`, `DELETE /mcp`, and lightweight `GET /health` liveness):
   - Non-loopback bindings require `PMGR_MCP_TOKEN` (at least 32 printable non-whitespace ASCII characters, never passed as a CLI flag) and a file-backed `PMGR_DB_PATH` (not `:memory:`). When loading from a `0600` env file via Node `--env-file`, write the literal generated token (Node `--env-file` does not expand shell `$()`).
   - Negotiates Streamable HTTP versions `2025-11-25`, `2025-06-18`, and `2025-03-26` (excluding `2024-11-05`), rejects browser `Origin` headers with `403`, and returns `405` on `GET /mcp`.
3. **Remote stdio-to-HTTP bridge (`pmgr mcp --remote <url>`)** — for stdio-only clients connecting to a remote `pmgr mcp --http` server without opening any local SQLite database:
   - **Command**: absolute path to Node.js 22+
   - **Args**: `["/absolute/path/to/project-mgr/dist/cli.js", "mcp", "--remote", "http://<host>:3100/mcp"]`
   - **Env**: `PMGR_MCP_TOKEN=<literal-token>` (optional `PMGR_MCP_MAX_RESPONSE_BYTES`, default 16 MiB)
   - Targets JSON-response Streamable HTTP (`pmgr mcp --http`), disables redirects, validates JSON-RPC 2.0 envelopes strictly, and transparently recovers once on server-confirmed `404` expired-session errors (never retrying timeouts or `5xx`).

`pmgr mcp` (`--stdio` / `--http`) fails closed when the target database is missing, empty, or not at schema version 6 (pass `--init` only when intentionally initializing a brand-new ledger; run `pmgr migrate` to upgrade an existing older ledger). Startup diagnostics on `--stdio` and `--remote` go to `stderr`; `stdout` is strictly reserved for JSON-RPC 2.0 frames.

MCP tools (`list_projects`, `get_current`, `list_open_work`, `list_todos`, `get_history`, `get_status_at`, `get_entry`, `set_project`, `add_status`, `create_todo`, `update_todo`, `convert_next_step`, `complete_entry`, `revoke_completion`) share the same domain rules as the CLI, with two key safeguards:

- `add_status` requires an explicit valid `status` (never defaults to `completed`), defaults `nextMode` to `"carry"` and `source` to `"agent"`, omits `description`/`notes` (`set_project` owns metadata), and returns `{ entry, inserted }`. When `externalRef` replays an existing entry, `inserted` is `false` and new `doneTodoUids`/`cancelTodoUids` are not applied; never reuse an `externalRef` across distinct updates.
- On an uncertain write outcome (`create_todo`, `add_status` without `externalRef`, or `revoke_completion`), do not blindly retry: read back `get_current`, `list_todos` / `list_open_work`, and complete paged `get_history` using the same conservative recovery rules as the CLI.
