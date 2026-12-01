# Review: Issue — `pmgr add` defaults to `completed` when `--status` is omitted

Append-only. Add later review rounds below; preserve earlier findings and evidence.

Issue: [2026-11-06-add-default-status-completed](../issues/2026-11-06-add-default-status-completed.md)
Related: [Agent task continuity and closeout](../requirements/agent-task-continuity-and-closeout.md) and [its review](./2026-11-10-agent-task-continuity-and-closeout.md)

## Round 1 — Issue and proposed-fix review (2026-11-10, Asia/Shanghai)

Reviewer: Antigravity (Gemini 4 Argon), conversation `052d3780-06b4-43c7-b6e1-6922180bd661`.

Disposition: **CONFIRMED root cause; needs contract decisions (F1–F3) before coding.** The reported defect is real and high-impact: omitting `--status` on a routine `pmgr add` (such as closing a Todo or replacing pins) silently writes `status: "completed"` and flips the project's current status to `completed`. However, implementing the suggested fix directly in `validateStatusEntry` or tying it only to `nextMode === "carry"` would either break existing domain/import contracts or leave one of the two reported reproduction commands (`--replace-next` without `--status`) unfixed.

### Review basis

- Repository HEAD: `3744f37d0a8090568273aad1448b188549df1402`; package `0.5.3`.
- Reviewed issue: untracked `docs/issues/2026-11-06-add-default-status-completed.md`, SHA-256 `3c6035f28ab74557365cb7d588f08472545e03456002a093beb9a2f9985cac4f`. Line numbers below refer to this file.
- Inspected all callers of `validateStatusEntry`, `addStatus`, `importStatuses`, `importLedger`, `existingIdentity`, `completeActivity`, `openWork`, and CLI `add` across `src/domain.ts`, `src/db.ts`, `src/cli.ts`, `src/server.ts`, `src/web/script.ts`, and `test/*.test.ts`.
- Baseline checks: `pnpm typecheck` and `pnpm lint` pass on `HEAD`.

### Findings

#### F1 / Major — Status inheritance must NOT be coupled to `nextMode === "carry"`

Location: lines 15–16, 39, 43, 46.

The second reproduction command in the issue itself (lines 15–16) is:

```bash
pmgr add --project negrisk-basket --summary "清理失效 next 指针" \
  --replace-next --source agent --json
```

Here `--replace-next` sets `nextMode: "replace"` (`src/cli.ts:578`). Yet line 39 and Recommendation 4 (line 46: "补测试：carry 模式 + 无 `--status` 不改变 effectiveStatus") frame the behavior around `carry` mode.

`--replace-next` controls only whether `nextTodoUids` are carried or replaced; it does not mean the project is completed. If status inheritance is gated on `nextMode === "carry"`, running `pmgr add --project P --summary "..." --replace-next` without `--status` will **still** silently flip project `P` to `completed`.

**Required revision:** decouple status defaulting from `nextMode`. Whenever `--status` is omitted on `add` for a project that already has a snapshot, inherit `latest.status` in **both** `carry` and `replace` pin modes. Test both `pmgr add` (carry) and `pmgr add --replace-next` without `--status`.

#### F2 / Major — Define the exact layer boundary (`src/domain.ts` vs `src/db.ts` vs `src/cli.ts`) and lock the first-snapshot rule

Location: lines 28–37, 43–46.

The issue points to `validateStatusEntry` in `src/domain.ts:227–235` as the root cause and leaves open whether a project with no history should **error** or **default to `active`** when `--status` is omitted. Code inspection shows why the layer choice matters:

1. **`validateStatusEntry` in `src/domain.ts` is pure and has no database handle.** It cannot query `current(db, project)[0]`. It is also called directly by `importStatuses` (`src/db.ts:658`), `importLedger` (`src/db.ts:1157, 1178`), and unit tests (`test/core.test.ts:63–68`, `test/next-todos.test.ts:37–108`).
2. **Answer to Recommendation 3 (`import` dependency):** Confirmed in code:
   - Versioned bundle exports (`toPortableStatusEntry`, `src/domain.ts:281–301`) always emit explicit `status`.
   - Legacy/raw entry imports (`importStatuses` and the non-bundle branch of `importLedger`, tested in `test/core.test.ts:309–312, 376–387`) call `validateStatusEntry(value, "import")` directly and rely on its stateless validation.
   - Therefore, `validateStatusEntry`, `importStatuses`, and `importLedger` must remain unchanged.
3. **Domain `addStatus(db, value)` vs CLI `pmgr add` on the first snapshot of a project:**
   - Across `test/open-work.test.ts` (~30 calls), `test/todo-edit.test.ts` (lines 48, 786), `test/core.test.ts` (line 263), and `test/next-todos.test.ts` (line 120), existing domain tests call `addStatus(db, { project: "demo", summary: "..." })` **without `status`** on a fresh database where `"demo"` has no prior snapshots. In addition, `next-todo-current-consistency.md` AC12 explicitly requires domain `addStatus` calls to remain backward-compatible with existing tests.
   - In the CLI test suite, only **one** call omits `--status` on a project's first snapshot: `test/todo-edit.test.ts:606` (`cli("add", "--project", "demo", "--summary", "pin", "--next-todo", todo.uid)`).

**Recommended contract to lock before implementation:**

- **Where status carry happens:**
  - In `addStatus` (`src/db.ts`), when `fields.status === undefined || fields.status === null` and `latest = current(db, input.project)[0]` exists, inherit `latest.status`.
  - **First snapshot of a project (`latest === undefined`) when `status` is omitted:**
    - **Option 1A (Strict CLI, compatible domain):** CLI `pmgr add` (`src/cli.ts`) throws `ValidationError("--status is required for the first snapshot of a project")` when `flags.status === undefined` and the project has no existing snapshot (catching accidental `--project` slug typos on maintenance writes!), while direct domain `addStatus` falls back to `"completed"` (or `"active"`) when `latest === undefined` so all 30+ domain tests pass unchanged (updating only `test/todo-edit.test.ts:606` to pass `--status active`).
    - **Option 1B (Inherit `latest.status` when present; otherwise default to `"active"` in CLI `add` / `addStatus`):** Zero CLI or domain test failures on first-snapshot writes unless a test specifically asserts `"completed"` (`test/core.test.ts:63` tests `validateStatusEntry` directly, not `addStatus`). However, Option 1B means a typo in `--project <slug>` during a status-omitted maintenance `add` will silently create a new `active` project instead of failing fast.
  - **Recommendation:** **Option 1A** (inherit `latest.status` when a prior snapshot exists; require explicit `--status` on CLI `add` when the project has no prior snapshot).

#### F3 / Minor — Preserve `--external-ref` and fixed-UID retry ordering in `addStatus`

Location: `src/db.ts:466–483`.

In `addStatus` today:

```ts
const input = validateStatusEntry(fields, defaultSource);
...
return db.transaction(() => {
  const replay = existingIdentity(db, input, undefined, true, nextMode === "carry");
  if (replay) {
    linkCompletions(db, completes, replay.entry.uid, input.source);
    return replay;
  }
  const latest = current(db, input.project)[0];
```

If status resolution is added to `addStatus` / CLI `add`, two ordering subtleties must be respected:

1. **`--external-ref` replay and cross-project conflict check (`src/db.ts:381–396`):** If a caller replays an existing `--external-ref` (or triggers the cross-project conflict check in `test/core.test.ts:168` on `"wrong-project"`, which has no snapshots), `existingIdentity` for `externalRef` must still run before any "first snapshot requires `--status`" error.
2. **Fixed-UID retry (`src/db.ts:361–379`):** If a snapshot was created with omitted `status` (inheriting `"active"` from `latest`), and a later snapshot changes the project's status to `"paused"`, a subsequent fixed-UID retry of the first write with omitted `status` would fail with `conflicting entry uid` if it resolves `status` from the _current_ `latest` (`"paused"`) prior to `existingIdentity`. Either resolve omitted `status` on a fixed-UID hit against `existing.status` (or document that fixed-UID callers should pass explicit `status`, alongside L2/L3 in `docs/architecture.md`, since CLI `add` never passes `uid`).

#### F4 / Minor — Correct the problem statement's description of `openWork` / daily checklist filtering

Location: lines 20–22.

Line 20 says:

> 结果：项目从「active 项目」视图消失，其 open nextTodos 被每日清单按规则过滤掉，用户无感知。

In `project-mgr` itself, neither `openWork(db)` (`src/db.ts:685–789`, which powers `pmgr next` and `current --json`'s `openWork`) nor `listTodos(db)` filters out open Todos when a project's latest snapshot has `status: "completed"`. That is why line 22 observed "sui-liquidate 最新快照已 completed 却仍挂 4 条 open nextTodo": `pmgr next` / `current` continued to expose those 4 open Todos while the project's `status` was `completed`.

What actually changes inside `project-mgr` when `status` flips to `completed` is:

- `current(db)[0].status` and `effectiveStatus` become `"completed"`;
- `listProjects(db)` reports `latestStatus.status === "completed"`;
- Dashboard `/api/stats` (`src/server.ts:194`, `src/web/script.ts:51`) decrements `statActive` (`statusCounts.active`).

Any filtering of open Todos for `completed` projects happens in an external daily-digest consumer or prompt that filters `pmgr current --json` by `status === "active"`. Note this distinction in the issue so an implementer does not look for or modify status filtering inside `openWork`.

#### F5 / Nit — `skills/project-mgr/SKILL.md:24` already has the pre-fix warning proposed in Recommendation 5

Location: line 47; compare `skills/project-mgr/SKILL.md:24`.

Recommendation 5 says: "在修复前，skill 里提示 agent 追加快照务必显式带 `--status`。" `skills/project-mgr/SKILL.md:24` already contains this exact instruction (_"Explicitly pass `--status` on every `add`, and include `status` in every agent-authored import entry. The CLI defaults to `completed`; do not rely on that default."_). The fact that agents still omitted `--status` on 2026-11-05 and 2026-11-06 confirms that skill text alone is not a sufficient safeguard and the CLI/domain default should be fixed in code.

When the code fix is implemented, update these four places together:

- `src/cli.ts:192–195` (`add` help synopsis and options description)
- `skills/project-mgr/SKILL.md:24`
- `README.md:192`
- `README_CN.md:190`
- `docs/architecture.md:49,69`
