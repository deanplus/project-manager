# Agent 任务连续性、待验收归属与收尾对账

状态：Draft（待 review，未实现）
日期：2026-11-10（Asia/Shanghai）
基于：[Next actions vs. watch items](next-actions-vs-watch-items.md)、[Next-Todo / current consistency](next-todo-current-consistency.md)、[Todo start/due and edit](todo-start-due-and-edit.md)

## 背景与问题

0.5.3 已有 carry 模式、`--cancel-todo` / `--done-todo`、`todo-update` 原地编辑，但真实账本里仍反复出现三类问题：

1. **同一任务换了多个 ID。** agent 在一次处理（多轮修复 / 复审 / 重试）中，每一轮都新建一条 Todo，而不是沿用原 Todo。
   例：project-mgr 的「作者修复 F12–F14 后继续复审」`1aa6fbe6`、「修复残余 F13 与 F15 后继续复审」`2a196bfa` 都是同一个 PR #1 review 任务的不同轮次，最后都只能 cancelled。
   sui-liquidate 的 `6117c972 → d5ba7c88 → 7094af0c → 842ff9ff → 1ff5d945 → ba1b9f10` 也是同类链条。
2. **「待验收」被写成下一步 / Todo。** 例如「用实际日报身份验收只读摘要出口……」「E 常驻部署和现场验收」「按时序用例复审」这类内容进了 `--next`，每天出现在今日清单里，和真正可执行的动作混在一起，标题也越拉越长。
3. **收尾不对账。** 一次会话做完了事，但没有把对应 Todo 标 completed、没有核对项目 `--status`，导致：已完成的 Todo 继续 open、快照 summary 写着「已完成 X」而 Todo 仍挂着、项目状态被误写（见 [issue: add 默认 completed](../issues/2026-11-06-add-default-status-completed.md)）。

## 目标

- R1：一个任务在 agent 处理全过程中只有一个 Todo UID，除非明确是新任务。
- R2：「待验收」属于项目状态，不进入 `--next`、不新建 Todo。
- R3：每次会话收尾，agent 必须过一遍该项目的状态并处理已完成项。

## 非目标

- 模糊/语义自动去重、自动取消（沿用前序需求 M3：关闭 Todo 需要证据）。
- 修复 `add` 默认 status（单独见 issue 文档，但 R3 依赖它的规避方式）。
- Dashboard UI 改动。

## 需求

### R1 同一任务沿用同一 Todo UID

- R1.1 agent 开始处理某项工作时，先 `pmgr next --project P --json` / `pmgr todos --project P --json` 找到对应 Todo，记下 UID，后续所有写入都引用它。
- R1.2 以下情况**不新建 Todo**，沿用原 UID：
  - 同一任务的下一轮（修复后复审、第 N 轮 review、重试、续跑同一会话）；
  - 措辞修正、补充细节 → `todo-update --title/--content`；
  - 截止时间变化 → `todo-update --due-at`；
  - 进展记录 → `add --progress`（快照 carry 原 pin）。
- R1.3 仅在以下情况新建 Todo：用户明确提出新任务；或交付物 / 范围确实变了（此时在同一次 `add` 里 `--cancel-todo <旧UID>` 并在 `--progress` 写明替代关系）。
- R1.4 派发给队友 / 子 agent（Codex、Claude Code 等）的任务，在派发说明里带上 Todo UID，回报和账本写入都引用同一 UID。
- R1.5 （可选，CLI）`add` 支持 `--todo <uid>` 或在 `--progress` 中记录关联 UID，方便 history 追溯「这条快照是在处理哪个任务」。是否需要新字段见开放问题 Q1。

### R2 「待验收」留给项目，不写进下一步/待办

- R2.1 定义：**待验收** = 工作已做完，只差验证、确认或等外部反馈（例：「部署后现场验收」「用真实身份验证出口」「按用例复审」「等用户确认」）。它不是 Action（无法靠「现在去做」完成），也不是单纯免责声明。
- R2.2 待验收内容写在项目快照上，不得出现在 `--next`，也不得 `todo-add`。
- R2.3 原本的实现 Todo 在实现完成后即可 `--done-todo`；验收是否通过记录在后续快照的 `--progress` / `--summary`。验收失败要返工时，才新建（或重开）对应的 Action Todo。
- R2.4 存放位置（Q2 已定，2026-11-10 用户决定采用 A）：
  - **A（采用）**：仅文档、零代码。写进 `--progress`，统一前缀「待验收：」，一行一项；carry 不自动沿用，仍待验收的项每次收尾需在新快照 `--progress` 重写。
  - B（暂不做，留作后续）：快照新增可重复字段 `--pending-acceptance <text>`（carry 语义同 pins，可 `--clear-pending-acceptance` / 按项移除），`current` / `next --json` 单独输出 `pendingAcceptance`，今日清单可选择性展示为项目备注，而不是待办。
- R2.5 skill「Actions vs. watch items」表格增加一行「待验收」，归属列写 `--progress`（前缀「待验收：」）。
- R2.6 现有账本中待验收性质的 open Todo，按 next-actions-vs-watch-items R4 的方式由用户逐条确认后迁移，不批量自动处理。

### R3 收尾对账

每次会话结束、写最后一个 `add` 之前，agent 执行收尾清单：

- R3.1 读 `pmgr current --project P --json` 和 `pmgr next --project P --json`。
- R3.2 对本次处理过的每个 Todo：已完成且证据齐 → `--done-todo`；被替代 → `--cancel-todo`；仍在做 → 保持 open（可 `todo-update` 修正措辞/截止）。
- R3.3 快照 summary 声称完成的事，若对应 Todo 仍 open，必须二选一：标完成，或在 `--progress` 写明还差什么（禁止「summary 已完成 + Todo 仍 open」不加说明）。
- R3.4 核对项目状态：显式带 `--status`（active / paused / blocked / completed），默认沿用当前状态；只有整个项目完成才写 completed。
- R3.5 处理待验收：已验收通过的从项目待验收中移除并写进 summary/progress；新产生的待验收按 R2 记录。
- R3.6 写入后再读一次 `pmgr next --project P --json`，确认：完成/取消的 UID 不再出现，每个仍 open 的承诺只出现一次，pin 不超过约 5 条。
- R3.7 发现与本次无关的疑似重复、过期项：只在回复和 `--progress` 中报告，不自行关闭。
- R3.8 （可选，CLI）提供 `pmgr closeout --project P [--json]` 只读命令，输出：本项目 open Todo 中创建超过 7 天的、summary 声称完成但 Todo 仍 open 的、最新快照缺少显式 status 的、`--next` 里疑似待验收措辞的条目，作为 agent 收尾时的检查清单。见 Q3。

## 文档改动范围

- `skills/project-mgr/SKILL.md`：新增「同一任务同一 UID」「待验收」「收尾清单」三节；表格加「待验收」行。
- `README.md` / `README_CN.md` / `docs/architecture.md`：同步说明。
- 用户级 / 各项目 `AGENTS.md` 中涉及「结束时回写 pmgr」的段落，改为引用收尾清单。

## 验收标准

1. 一次多轮 review/修复任务结束后，`pmgr todos --project P` 中该任务只有一个 UID，状态为 completed。
2. 「待验收」类文字不出现在任何新写入的 `nextTodos`；今日清单里不再出现「…验收」「…复审」类待办。
3. 收尾后 `pmgr next` 中没有本次已完成的 Todo；最新快照 `status` 与收尾前一致（除非有意变更并在 progress 说明）。
4. summary 写「完成 X」的快照，对应 Todo 均为 completed 或 progress 中说明剩余项。
5. 若后续实现 closeout：有对应单测与 CLI help，`--json` 输出稳定。

## 开放问题

- Q1：R1 只靠文档约束，还是给 `add` 加 `--todo <uid>`（快照记录关联任务）？默认：先文档。
- Q2：~~A 还是 B~~ **已定：A**（2026-11-10）。若运行一段时间仍混乱再评估 B。
- Q3：是否实现只读 `pmgr closeout`？待定。
- Q4：今日清单是否展示项目「待验收」（作为项目备注而非待办）？默认：不展示，只在用户问时列出。
