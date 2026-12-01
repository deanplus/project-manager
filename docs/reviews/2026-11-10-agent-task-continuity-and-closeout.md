# Review: Agent task continuity, pending-acceptance ownership, and closeout reconciliation

Append-only. Add later review rounds below; preserve earlier findings and evidence.

Requirements: [Agent 任务连续性、待验收归属与收尾对账](../requirements/agent-task-continuity-and-closeout.md)
Related: [Issue: `pmgr add` defaults to `completed`](../issues/2026-11-06-add-default-status-completed.md) and [its review](./2026-11-10-add-default-status-completed.md)

## Round 1 — Requirements review (2026-11-10, Asia/Shanghai)

Reviewer: Antigravity (Gemini 4 Argon), conversation `052d3780-06b4-43c7-b6e1-6922180bd661`.

Disposition: **NO-GO as written.** The core direction is right: keep one Todo UID across multi-round agent work (R1), stop putting post-implementation acceptance waits into `--next` (R2, with Q2 locked to Option A), and enforce a session-closeout reconciliation checklist without adding speculative schema/CLI surface (R3). However, F1–F4 below must be resolved before updating `skills/project-mgr/SKILL.md` and the READMEs, because the current draft contains a direct contradiction between R1 and R2/AC2 on review tasks, leaves Option A's `--progress` persistence vulnerable to silent data loss across intermediate writes, and specifies a post-write check in R3.6 that cannot verify AC3.

### Review basis

- Repository HEAD: `3744f37d0a8090568273aad1448b188549df1402`; package `0.5.3`.
- Reviewed draft: untracked `docs/requirements/agent-task-continuity-and-closeout.md`, SHA-256 `d9c6d29c4fa0362b128ae84dd78a98d5e500b519476563696663152c583ebdac`. Line numbers below refer to this draft.
- Compared against `docs/requirements/next-todo-current-consistency.md`, `docs/requirements/next-actions-vs-watch-items.md`, `docs/requirements/todo-start-due-and-edit.md`, `docs/issues/2026-11-06-add-default-status-completed.md`, `skills/project-mgr/SKILL.md`, `README.md`, `README_CN.md`, `docs/architecture.md`, `src/domain.ts`, `src/db.ts`, and `src/cli.ts`.
- Baseline checks: `pnpm typecheck` and `pnpm lint` pass on `HEAD`.

### Findings

#### F1 / Major — R2.1 and AC2 ("复审" as forbidden pending-acceptance text) contradict R1 and AC1 (multi-round review as a single-UID Todo)

Location: lines 11–12, 34, 45, 65 (R3.8), 75–76 (AC1, AC2).

Problem 1 (line 12), R1.2 (line 34), and AC1 (line 75) use multi-round code review ("作者修复 F12–F14 后继续复审", "第 N 轮 review") as the canonical example of an actionable task that must keep **one open Todo UID** until all review rounds complete. Yet R2.1 (line 45) lists "按用例复审" as an example of **pending acceptance** (`待验收`) that must never be a Todo, and AC2 (line 76) states that the daily checklist must no longer contain any "…验收" or "…复审" Todo.

Under the accepted classification test in `skills/project-mgr/SKILL.md:101` (_"If someone were free right now, could they start this and finish it by working on it?"_):

- An active code/test review round that an agent or engineer can start and execute is an **Action** (one Todo UID across rounds per R1; round-specific state belongs in `--progress` or `todo-update --content`, not in new Todo UIDs).
- Only when the agent's implementation and self/cross-review deliverables are **finished and handed off**—so what remains waits on user sign-off, live production credentials unavailable to the session, or post-deployment observation—does the item fail the action test and become **Pending acceptance (`待验收`)** under R2.

**Required revision:**

1. Define `待验收` (Pending acceptance) in R2.1 by the behavioral gate (deliverable completed; remaining check requires external/user confirmation, live environment credentials, or post-deploy runtime observation and cannot be completed by an agent working on it right now), not by the substring "复审".
2. Remove "按用例复审" from R2.1's examples (or qualify it as waiting on an external party/environment), and revise AC2 so it bans pending-acceptance waits from `nextTodos` rather than banning legitimate review Todos covered by R1/AC1.
3. In R1.2, add one sentence: keep the Todo `title` stable as the task/deliverable name (e.g., "Complete independent review of PR #1") instead of rewriting `title` with each round's delta; record round-by-round progress in `add --progress` (or `todo-update --content`). That way carry mode preserves the pin automatically without tempting agents to pass `--next "<round N wording>"` (which creates a duplicate UID whenever the string changes).

#### F2 / Major — Option A (`--progress` prefix `待验收：`) loses pending-acceptance items on the next snapshot unless carry-over and CLI constraints are specified

Location: lines 47–51 (R2.3–R2.5), 58 (R3.1), 62 (R3.5).

With Q2 locked to Option A (lines 48–49), pending-acceptance items live only in snapshot `progress` text and are **not** carried by the database (`src/db.ts` carries `nextTodoUids`, never `progress`). Three concrete gaps follow:

1. **Silent drop across maintenance or partial snapshots.** R3.1 reads only `pmgr current --project P --json` (the single latest snapshot) and `pmgr next`. If any intermediate `add`—such as a ledger-maintenance write (`--cancel-todo` / `--replace-next`), a sub-project tag update, or a `completeActivity` follow-up—omits `--progress` or writes only that turn's work, the previous snapshot's `待验收：` lines disappear from `current` on the next session.
2. **CLI flag and length constraints.** In `src/cli.ts:46–55,85`, `--progress` is **not** a repeatable flag (`--progress may only be supplied once`), and `src/domain.ts:133–134` caps `progress` at 2,000 characters after trimming. R2.4's "写进 `--progress`，统一前缀「待验收：」，一行一项" must state that all `待验收：` items are newline-separated lines inside a **single** `--progress` argument, not repeated `--progress` flags.
3. **Interaction with `SKILL.md:148` ("evidence for every commitment in its title") and R2a handoff.** R2.3 allows `--done-todo` on the implementation Todo while acceptance is still pending, and R2.6 migrates existing pending-acceptance Todos out of `todos`. Without an explicit rule, completing a Todo whose title was written as "Implement X and verify in production" falsely claims production verification happened (violating M3 of `next-todo-current-consistency.md`), and cancelling an open acceptance Todo into a transient `--progress` line is weaker than the durable `repo todo.md` handoff required for watches in `next-actions-vs-watch-items.md` R2a.

**Required revision:**

1. State in R2.4 and R3.5 that before any `add`, the agent must read existing `待验收：` / `Pending acceptance:` lines from `current.progress` (and if the latest snapshot was a maintenance write without `progress`, check `pmgr history --project P --limit 5 --json`) and **copy every still-pending line verbatim** into the new snapshot's single `--progress` value, removing a line only when verification evidence is recorded or when the check is durably tracked in the owning repo's `todo.md`.
2. State in R2.3 that new Todo titles must name only the actionable deliverable (keeping post-delivery acceptance out of the title). When closing an existing Todo whose title bundled acceptance, either narrow the title via `todo-update --title` to the completed deliverable or explicitly record both the completed implementation evidence and the remaining `待验收：<check>` line in the same `add --progress` so the snapshot never claims acceptance passed.
3. State in R2.5 the exact bilingual convention for the documentation update: English docs (`skills/project-mgr/SKILL.md`, `README.md`, `docs/architecture.md`) add a **Pending acceptance** row using prefix `Pending acceptance:` (or `待验收：` in Chinese ledgers), and `README_CN.md` adds **待验收** using prefix `待验收：`.

#### F3 / Major — R3.6's post-write read (`pmgr next`) cannot verify AC3 (snapshot `status` and `progress`), and R3.1/R3.6 duplicate reads unnecessarily

Location: lines 58 (R3.1), 63 (R3.6), 71 (AGENTS.md scope), 77 (AC3).

- In `src/cli.ts:634–646` and `src/db.ts:759–761`, `pmgr current --project P --json` already includes `openWork: OpenWorkItem[]`, which is **identical** to the output of `pmgr next --project P --json` whenever project `P` has at least one snapshot (`test/open-work.test.ts:948`).
- Conversely, `pmgr next --project P --json` returns **only** `OpenWorkItem[]`; it does **not** return the latest snapshot's `status`, `effectiveStatus`, `summary`, or `progress`.
- Therefore, an agent following R3.6 literally (running only `pmgr next --project P --json` after `add`) **cannot verify AC3** ("最新快照 `status` 与收尾前一致") or confirm that `待验收：` lines were preserved in `progress`!

**Required revision:**

- In R3.1 (pre-write): read `pmgr current --project P --json` (which supplies the current `status`, `summary`, `progress` with any `待验收：` lines, and `openWork`). Run `pmgr next --project P --json` only when `current` returns `[]` (a project with pre-staged Todos but no snapshot yet).
- In R3.6 (post-write): read `pmgr current --project P --json` (matching the existing `current -> add -> current` workflow in `~/.agents/AGENTS.md`) and verify from that single response that:
  1. `status` (and `effectiveStatus`) matches the intended project status (not accidentally `completed`);
  2. `progress` retains all still-pending `待验收：` lines;
  3. `openWork` excludes all completed/cancelled UIDs from this turn, lists each remaining open commitment once, and has at most ~5 pinned items.

#### F4 / Minor — Clarify R1.1, R1.3, R1.4, R2.3, and R3.3/R3.4 edge cases

Location: lines 33–40 (R1), 47 (R2.3), 60–61 (R3.3, R3.4), 71 (Document scope).

1. **R1.1 (`pmgr next` vs `pmgr todos`):** `skills/project-mgr/SKILL.md:136` instructs agents to use `pmgr next --json` as the single canonical open-work checklist and not combine `nextSteps`, `nextTodos`, and `todos` by hand (`todos --project P` without `--status open` returns closed items and omits unassigned Todos pinned on `P`). R1.1 should use `pmgr next --project P --json` (or `current --project P --json`) to locate open Todos, reserving `pmgr todos --project P --json` for checking whether a task was already closed.
2. **R1.3 (new user task completed within the same session):** R1.3 says to create a new Todo when the user proposes a new task. Clarify that if the newly requested task is **completed within the current session**, no Todo should be created for it (per `SKILL.md:112`, do not create a Todo that restates the snapshot's own accomplishment); create a Todo only for actionable work that remains open after this session's write, or when establishing a tracked UID at the start of a multi-step/delegated task. Also cross-reference the existing `todo-add` + `add --next-todo <new> --cancel-todo <old>` recipe in `SKILL.md:152–185` when superseding requires metadata or mixed UID pinning.
3. **R1.4 (subagent / peer write responsibility):** When dispatching a task with a Todo UID to a subagent or external CLI (Codex, Claude Code), specify **who writes to `pmgr`**: read-only review/research subagents must only reference the Todo UID in their report back to the parent agent (and must not run `pmgr add` themselves), whereas autonomous takeover agents that are authorized to write to `pmgr` must update/carry that UID rather than creating a new one.
4. **R2.3 (reopening a closed Todo):** Note that `todo-update --uid <uid> --status open` clears `completedAt` and leaves the Todo **unpinned** (`pinned: false`) because closing removed it from `nextTodoUids`; if reopened for rework, pin it on the next snapshot with `add --next-todo <uid>`.
5. **R3.3 (summary vs open Todo):** If a Todo remains `open` because work is incomplete, the snapshot `--summary` must state the partial milestone actually completed in this round (not claim the whole Todo is finished and hide the caveat in `--progress`), while `--progress` states what remains.
6. **R3.4 (status wording):** Phrase R3.4 so agents do not misread "默认沿用当前状态" as "the CLI defaults to the current status": until [issue 2026-11-06](../issues/2026-11-06-add-default-status-completed.md) is implemented in code, the CLI still defaults omitted `--status` to `completed`. The agent must always pass `--status <current-status>` explicitly, choosing from all seven valid values (`idea`, `planned`, `active`, `blocked`, `paused`, `completed`, `archived`).
7. **Out-of-repo scope (line 71) and repository language rule:** Modifying user-level `~/.agents/AGENTS.md` or other repositories' `AGENTS.md` is an out-of-repo follow-up (separate from this repository's tracked deliverables and subject to user confirmation, matching `next-actions-vs-watch-items.md:151`). Also note that this repository's `AGENTS.md` requires project documentation (`skills/project-mgr/SKILL.md`, `README.md`, `docs/architecture.md`) to be written in English, with Chinese in `README_CN.md`.

### Open question recommendations

| Question                                      | Recommendation                                       | Rationale                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Q1:** Docs-only vs `add --todo <uid>`       | **Lock to docs-only (no new CLI flag or column).**   | Snapshots already record `nextTodoUids`, and `--done-todo` / `--cancel-todo` update Todo status atomically. Adding a snapshot-to-Todo association column requires migration 7 and portable v6 for little value when `--progress` can mention the active Todo UID directly.                                                                                                                                                                                                                             |
| **Q2:** Storage for `待验收`                  | **Already locked by user to Option A (2026-11-10).** | Zero code/schema change. Add the carry-over and single-`--progress` safeguards from F2 so Option A does not silently drop items.                                                                                                                                                                                                                                                                                                                                                                       |
| **Q3:** Read-only `pmgr closeout` CLI command | **Lock to NO (do not implement).**                   | Two of R3.8's four checks violate existing design constraints or schema reality: (1) detecting "summary claims completion while Todo is open" requires fuzzy/semantic matching (explicitly a non-goal at line 25); (2) detecting "latest snapshot lacked explicit `--status`" is impossible from SQLite because `validateStatusEntry` fills `"completed"` before `INSERT` (`src/domain.ts:228–230`, `src/db.ts:69`). `pmgr current --project P --json` already provides all closeout data in one read. |
| **Q4:** Show `待验收` in daily checklist      | **Lock to default (No).**                            | Under Option A, `待验收：` lives in `current.progress`. Keeping `pmgr next` strictly for executable `OpenWorkItem`s preserves the single-meaning Todo contract from `next-actions-vs-watch-items.md`.                                                                                                                                                                                                                                                                                                  |

### Conditions for GO

1. Resolve **F1** (align R2.1 and AC2 with R1/AC1 so active review tasks remain single-UID Todos while post-delivery external/user acceptance waits go to `待验收：`).
2. Resolve **F2** (specify `current.progress` carry-over across writes, single-flag multiline `--progress` usage within 2,000 chars, bilingual prefix convention, and title/evidence rules when closing an implementation Todo with pending acceptance).
3. Resolve **F3** (use `pmgr current --project P --json` in R3.1 and R3.6 so both `openWork` and snapshot `status`/`progress` are verified).
4. Fold in **F4** clarifications and lock **Q1, Q3, Q4** to their zero-code defaults.
