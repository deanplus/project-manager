# Issue: `pmgr add` 不带 `--status` 时默认记为 `completed`

- 发现日期：2026-11-06（Asia/Shanghai）
- 版本：project-mgr 0.5.3
- 严重度：MAJOR（静默改变项目状态，影响 current / 今日清单 / openWork 可见性）
- 状态：open（只记录，未改代码）

## 现象

为项目追加一条仅做账本维护的快照（如取消重复 Todo、清理失效 next 指针）时，没有显式传 `--status`：

```bash
pmgr add --project sui-liquidate --summary "合并重复 SDK 升级待办" \
  --cancel-todo 9324d84f-... --source agent --json
pmgr add --project negrisk-basket --summary "清理失效 next 指针" \
  --replace-next --source agent --json
```

两个原本 `active` 的项目，新快照都被写成 `"status":"completed"`，`effectiveStatus` 随之变成 completed。
结果：项目从「active 项目」视图消失，其 open nextTodos 被每日清单按规则过滤掉，用户无感知。

11-05/11-06 每日清单里观察到的「sui-liquidate 最新快照已 completed 却仍挂 4 条 open nextTodo」，高度疑似同一原因（某次 agent `add` 漏带 `--status`）。

已手动补快照 `--status active` 更正（entry #2194 sui-liquidate、#2195 negrisk-basket）。

## 根因

`src/domain.ts` `validateStatusEntry`：

```ts
let statusInput = input.status;
if (statusInput === undefined || statusInput === null) {
  statusInput = "completed";
}
```

CLI `add` 把未传的 `--status` 作为 `undefined` 传入 `addStatus` → 默认值 `completed`。

与 `nextMode` 的默认 `carry`（沿用上一快照的 pins）语义不一致：pins 默认沿用，status 却默认改成 completed。

## 建议修复（待决定）

1. **推荐**：`add` 未传 `--status` 时沿用该项目最新快照的 `status`；项目无历史快照时报错要求显式 `--status`（或默认 `active`）。
2. 备选：`add` 强制要求 `--status`（破坏性较大，影响现有脚本/skill）。
3. `import` 路径保持严格/现状，避免改变历史导入语义；需单独确认 import 是否也依赖此默认。
4. 补测试：carry 模式 + 无 `--status` 不改变 effectiveStatus；首条快照的行为。
5. 文档：README / skills/project-mgr/SKILL.md 的 `add` 说明写清 status 默认行为；在修复前，skill 里提示 agent 追加快照务必显式带 `--status`。

## 相关

- 用户 11-06 指示「pmgr 可优化点你去处理下」时触发。
