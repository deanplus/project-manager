# Project Manager

[English](README.md)

`project-mgr` 是一个面向个人与 AI Agent 的本地优先项目状态账本。它将**只追加的状态时间线**（带时间戳的进展、阻塞、决策快照与完成事件）与**可原地修改的项目元数据及待办（Todo）**结合在一起。

- **只追加的时间线**：状态快照（`add`）、完成/撤销事件（`complete`、`revoke-completion`）以及快照中保存的 `nextTodoUids` 引用列表不会被覆盖。
- **可变的当前状态**：项目元数据（`set-project`）和待办（`todo-add`、`todo-update`）支持原地修改。查询历史时，`history` 会按所引用 Todo 的**当前实时标题和状态**解析 `nextTodos`；`at` 则返回该时刻存储的原始快照与引用，不还原历史 Todo 文案或历史完成关系。
- **运行形态**：默认直连本机 SQLite 文件（无需账号或云服务），按需可选本地 Web 看板（`pmgr serve`）、stdio/HTTP MCP 模式（`pmgr mcp`），以及在包含远程能力的构建中使用的原生 CLI 远程模式。

## 安装与快速上手

需要 **Node.js 22+**。

### 1. 安装 CLI

推荐全局安装（本机可执行文件稳定、可离线运行，避免每次临时解析原生模块 `better-sqlite3`）：

```bash
npm install --global project-mgr
```

也可以在源码仓库之外的空目录里用 npm 单次试用，避免 npx 选中尚未构建的本地包。

```bash
npx --yes --package project-mgr pmgr --help
```

这条命令只显示帮助，运行后不会留下全局的 `pmgr` 命令。下文的 Bash 示例默认已全局安装。仅用 npx 试跑时，把每条命令中的 `pmgr` 换成 `npx --yes --package project-mgr pmgr`，保留前面的 `env` 和数据库路径设置。

> [!NOTE]
> **原生 CLI 远程模式**（`config.env` / `PMGR_REMOTE_URL`）需要 **`project-mgr` 0.7.0+**（详见[原生 CLI 远程模式](#2-在客户端机器配置原生-cli-远程模式)）。旧版本（`<= 0.6.0`）会忽略 `config.env`、`PMGR_CONFIG_PATH` 和 `PMGR_REMOTE_URL`，包括 `config.env` 中的本地数据库路径。依赖 `PMGR_CONFIG_PATH`、`config.env` 或 `PMGR_REMOTE_URL` 选择任何账本时，请在运行账本命令前确认实际调用的命令的帮助中同时包含 `PMGR_REMOTE_URL` 和 `PMGR_CONFIG_PATH`。明确选择本地 SQLite 账本时，请指定 `PMGR_DB_PATH` 并取消设置 `PMGR_REMOTE_URL`。

### 2. 在隔离的演示账本中快速体验

只读命令（`current`、`next`、`todos`、`projects`、`list`、`history`、`at`、`export`）会以 SQLite 只读模式（`readonly: true, fileMustExist: true`）打开文件型数据库，文件不存在时会主动报错而不会自动建库。首次写入命令（`add`、`set-project`、`todo-add`、`import`）或 `pmgr mcp --init` 才会初始化新的本地 SQLite 文件。

为避免影响已有的本地或远程账本，请先在独占临时目录中体验：

```bash
DEMO_DIR="$(mktemp -d)" || exit 1
DEMO_DB="$DEMO_DIR/demo.sqlite"

env -u PMGR_REMOTE_URL PMGR_DB_PATH="$DEMO_DB" pmgr add \
  --project demo \
  --status active \
  --summary "初始化演示账本" \
  --progress "写入第一条状态快照" \
  --next "查看当前状态与待办清单"

env -u PMGR_REMOTE_URL PMGR_DB_PATH="$DEMO_DB" pmgr current
env -u PMGR_REMOTE_URL PMGR_DB_PATH="$DEMO_DB" pmgr next
env -u PMGR_REMOTE_URL PMGR_DB_PATH="$DEMO_DB" pmgr history --project demo

rm -rf "$DEMO_DIR"
```

`add` 打印新快照的 JSON。`current` 应显示 `demo` 处于 `active` 状态，待办「查看当前状态与待办清单」标有 `[pinned]`。`next` 列出同一条待办及其 UID，`history` 显示「初始化演示账本」这条快照。

### 3. 初始化正式账本

默认情况下，`pmgr` 将本地账本保存在 `~/.local/share/project-mgr/project-mgr.sqlite`（首次写入时自动创建父目录）。

向正式账本写入前，请先确认环境中没有意外设置 `PMGR_DB_PATH`、`PMGR_REMOTE_URL`、`PMGR_CONFIG_PATH` 或 `~/.config/project-mgr/config.env`。如需明确初始化默认本地账本（避免受现有配置干扰）：

```bash
env -u PMGR_REMOTE_URL PMGR_DB_PATH="$HOME/.local/share/project-mgr/project-mgr.sqlite" \
  pmgr set-project --project my-project --description "项目简介"

env -u PMGR_REMOTE_URL PMGR_DB_PATH="$HOME/.local/share/project-mgr/project-mgr.sqlite" \
  pmgr add --project my-project --status active \
  --summary "初始化项目账本" \
  --next "确定首个里程碑"
```

只有在环境变量和配置文件均未选中其他目标时，后续直接运行 `pmgr current`、`pmgr next`、`pmgr serve` 才会自动访问该默认账本。否则请继续显式指定本地数据库路径（并取消设置 `PMGR_REMOTE_URL`），或在所用构建支持的配置文件中指定该路径。

## CLI 帮助与版本

```bash
pmgr                    # 显示通用帮助
pmgr -h                 # 同 --help 或 help
pmgr add --help         # 查看单个命令的用法和选项
pmgr help history       # 等价于 history -h
pmgr -v                 # 同 -V、--version 或 version
```

帮助与版本命令不会打开或创建数据库，也不会读取 `config.env`。所有动作同样支持兼容写法 `pmgr status <action>`（例如 `pmgr status current`）。

## 日常 CLI 使用指南

### 记录状态快照（`add`）

```bash
pmgr add \
  --project my-project \
  --status active \
  --summary "完成认证中间件" \
  --progress "JWT 校验与集成测试均已通过" \
  --next "补充接口限流" \
  --decision "保持无状态会话令牌" \
  --tag backend
```

必填参数：

- `--project`：唯一项目标识（英文字母、数字、`.`、`_`、`-`，需以字母或数字开头）。
- `--summary`：本次进展或里程碑的简洁摘要。

常用可选参数：

- `--status`：可选 `idea`、`planned`、`active`、`blocked`、`paused`、`completed`、`archived`（`done` 为 `completed` 别名）。**请始终显式传入 `--status`**：出于向后兼容，省略 `--status` 目前仍默认记为 `completed`。`--status` 表示整个项目的状态（`current.status` 取自最新快照，未完成 Todo 不会让项目自动保持 `active`）。
- `--progress`：已完成工作、验证证据以及状态备注（如未 push 提交、待部署/待审批、本轮未验证项或观察项上下文）。
- `--blocker`、`--next`、`--next-todo`、`--done-todo`、`--cancel-todo`、`--decision`、`--tag`、`--completes`：均可重复传入。
- `--replace-next`：替换或清空当前置顶 Todo，而不沿用旧置顶（不会关闭 Todo）。
- `--description` / `--notes`：本地 `add` 时顺带更新项目元数据（远程模式下拒绝，请改用 `pmgr set-project`）。
- `--at`：状态实际发生时间（带时区的 ISO 8601 时间戳，默认当前时间）。
- `--source`：`human`、`agent` 或 `import`（默认 `human`）。
- `--external-ref`：全局唯一幂等键。同项目重复写入返回已有记录；跨项目复用会报错。CLI 输出快照本身（MCP `add_status` 还返回 `inserted` 标志）。重复写入不会应用新的 Todo 关闭操作，但显式传入的 `--completes` 链接仍可应用于已有快照。不同更新不要复用同一个键。
- `--json`：输出稳定 JSON。

### 管理待办（`--next`、`todo-add`、`todo-update`、`next`）

`add --next` 与 `todo-add` 操作的是**同一种 Todo 实体**，按场景选择即可：

| 使用意图                                          | 推荐命令                               |
| ------------------------------------------------- | -------------------------------------- |
| 记录项目进展，同时原子创建/置顶简单下一步         | `pmgr add ... --next "<标题>"`         |
| 独立创建 Todo（无快照、未归属项目、带时间或详情） | `pmgr todo-add --title "<标题>" [...]` |
| 把已有 Todo UID 置顶到状态快照                    | `pmgr add ... --next-todo <uid>`       |

核心规则：

- **标准每日清单**：统一使用 `pmgr next [--project <name>] [--json]`（也支持 `pmgr status next`），不要手工拼接 `nextSteps`、`nextTodos` 和 `todos`。
- **每次更新前后对账**：在 `add` 前运行 `pmgr next --project P --json`。同一交付或同一次行动保留原 UID；已被替代的任务在同一 `add` 中用 `--cancel-todo` 取消，并在 `--progress` 记录原因；独立任务继续保留。只核对本次更新涉及的承诺。写入后再次查询 `next`，必要时用 `todos` 核对最终状态。对于明确初始化的全新本地账本，首次读取报文件不存在时可初始化并回读。
- **默认 carry（沿用置顶）**：CLI `add` 默认保留现有未完成置顶，`--next` 负责追加。精确匹配（去首尾空白、区分大小写）的标题会复用该项目下已有未完成 Todo，或已置顶在该项目上的未归属 Todo（优先复用已置顶项，其次按创建时间和 UID 取最早者）。同一次 `add` 中重复的新标题仍会创建独立 Todo。使用 `--replace-next` 可显式替换或清空置顶，但不会关闭 Todo。
- **同事务关闭待办**：在 `add` 中使用可重复的 `--done-todo <uid>` 和 `--cancel-todo <uid>`，可与新快照在同一事务内完成或取消 Todo。系统不会按时间或相似度自动取消任何 Todo。
- **`todo-add` 特点**：每次 `todo-add` 都会创建新的独立 UID，不追加状态快照。指定 `--project` 时要求该项目已存在；不传 `--project` 可创建未归属 Todo（`project: null`），后续仍可通过 `add --next-todo <uid>` 置顶到某个项目且保持未归属。只要 Todo 被任何 `nextTodoUids` 引用或关联到来源快照，其所属项目就不可再变更。
- **混合置顶（`todo-add` + `add --next-todo`）与失败恢复**：`add` 禁止同时传入 `--next` 与 `--next-todo`，也禁止在同一列表内重复 UID。若既要置顶已有未置顶 Todo 又要新增待办，请先逐条运行 `pmgr todo-add --project P --title "<新任务>" --json`（记录每个返回的 UID），再执行一次 `pmgr add --project P --status <状态> --summary "..." --next-todo <已有UID> --next-todo <新UID> [--cancel-todo <旧UID>] --json`。由于这几条命令不构成单个事务，且 `add` 先提交后输出结果，若发生失败或结果不确定，请先读取 `pmgr current --project P --json`、`pmgr todos --project P --json` 以及完整分页历史（循环执行 `pmgr history --project P --limit 100 --offset <n> --json` 直到某页少于 100 条，不要加 `--since`），再决定重试或清理：若已有快照包含本次摘要及新建 Todo 的 UID，保留所有新建 Todo，停止重试；否则仅可取消（`todo-update --uid <uid> --status cancelled`）或复用本次明确记录且未被任何快照引用的 UID。若创建阶段未完成，应重新规划后再执行 `add`；标题或创建时间匹配不足以确认 Todo 归属。若状态不可读或 UID 丢失，不要改动受影响的 Todo，直接报告。

#### Todo 时间排期与编辑（`todo-add`、`todo-update`）

```bash
pmgr todo-add --project my-project --title "检查接口配额" \
  --start-at 2026-11-04T18:00:00+08:00 \
  --due-at 2026-11-04T19:00:00+08:00 \
  --content "核对用量并记录证据" --json

pmgr todo-update --uid <todo-uuid> --title "复核 API 配额" --due-at 2026-11-05T19:00:00+08:00 --json
pmgr todo-update --uid <todo-uuid> --clear-start-at --clear-due-at --clear-content --json
pmgr todo-update --uid <todo-uuid> --status completed --json
```

- `startAt`（计划开始时间）与 `dueAt`（截止时间）相互独立且均为可选，默认 `null`（不自动推断日期，也不触发提醒）。同时存在时必须满足 `startAt <= dueAt`。
- 时间格式必须为带显式时区的整秒 ISO 8601（`YYYY-MM-DDTHH:mm:ssZ` 或 `YYYY-MM-DDTHH:mm:ss±HH:mm`，偏移小时 `00`–`23`、分钟 `00`–`59`，`-00:00` 按 UTC 处理；拒绝仅日期、小数秒、`24:00`、闰秒及小写 `t`/`z`）。存储与输出统一为标准 UTC。
- 标题必填（去首尾空白后 1–2,000 字符）。`--content` 为可选多行纯文本，最多 8,000 个 JS 码元（空白文本归一化为 `null`；`--content ""` 会报错，清空请使用 `--clear-content`）。`--clear-*` 与对应设值参数互斥；CLI 解析器不支持以 `--` 开头的值。
- `todo-update` 在单事务内原子更新传入字段（`title`、`content`、`startAt`、`dueAt`、`status`、`project`），未传字段保持不变；不会写快照或审计记录，若需保留改期原因或旧文案证据，请另行执行 `pmgr add --progress ...`。
- 同一交付或同一次行动改期时，通过 `todo-update --due-at` 保留原 UID；仅在交付、行动或范围变化时取消旧 Todo 并新建。未来与已逾期的未完成 Todo 都会显示。
- 文本模式下的 `next`、`current`、`todos` 会在有截止时间时追加 ` [due <UTC>]`；完整字段见 `--json`。

#### 行动项 vs 观察项与旧数据转换

Todo 仅用于“现在（或到期时）有人投入精力就能直接完成”的具体工作：

| 类别     | 放置位置                                                                       |
| -------- | ------------------------------------------------------------------------------ |
| 行动项   | `--next`（或 `todo-add`）                                                      |
| 定时行动 | `todo-add --due-at <ISO时间>`，再用 `add --next-todo <uid>` 置顶               |
| 观察项   | 仓库 `todo.md`（记录门禁与证据）+ 定时任务负责复查时间；在 `--progress` 中说明 |
| 状态备注 | 仅写进 `--progress`（如未 push 提交、待部署/审批、本轮未验证项，不要建 Todo）  |

只有在每个观察条件及证据已记录到所属文档，且承诺的检查已建立并验证定时任务后，才可取消对应的观察 Todo。取消时在 `--progress` 记录这些去向。

历史旧快照中的字符串 `nextSteps` 保持可读，直到显式执行幂等的 `pmgr todo-convert`（不追加新快照）：

```bash
pmgr todo-convert --entry <id-or-uid> --index 0 --json
pmgr todo-convert --project my-project --json
```

仅在明确要求转换全部当前旧版来源时，在账本主机上将 `$DB` 设为目标本地账本的绝对路径、`$BACKUP` 设为尚不存在的绝对备份文件路径。成功完整备份该账本后才执行转换：

```bash
test -n "$DB" && test -n "$BACKUP" && test ! -e "$BACKUP" && \
  sqlite3 -readonly "$DB" ".backup '$BACKUP'" && \
  env -u PMGR_REMOTE_URL PMGR_DB_PATH="$DB" pmgr todo-convert --all --json
```

只要仍有未转换的旧版索引，默认 carry 模式的 `add` 就会保留完整旧字符串列表及来源 UID。此时新增下一步须先转换或指定 `--replace-next`。全部索引均已转换为 Todo 后，下一次 carry 模式的 `add` 会按原索引顺序保存未完成 Todo 的引用；历史快照保持不变。

完整的 Agent 对账细则见 [skills/project-mgr/SKILL.md](skills/project-mgr/SKILL.md)，底层存储、迁移与已知固定 UID 重试限制（L2/L3）见 [Architecture 文档](https://github.com/deanplus/project-manager/blob/main/docs/architecture.md)（源码仓库本地路径 `docs/architecture.md`）。

### 项目元数据与模糊搜索（`set-project`、`projects`、`list`）

```bash
pmgr set-project \
  --project my-project \
  --display-name "My Project" \
  --description "本地优先项目状态账本" \
  --notes "长期架构约束与关键说明"

pmgr set-project --project my-project --clear-description --clear-notes
pmgr projects
pmgr list --query "账本" --json
```

`projects`（别名 `list`）支持跨项目 slug、显示名称、简介、备注、最新快照摘要与标签的模糊匹配。

### 查询、时间回溯与活动补全（`current`、`history`、`at`、`complete`）

```bash
pmgr current
pmgr current --project my-project --json
pmgr history --project my-project --since 2026-08-01T00:00:00Z --limit 20 --offset 0
pmgr history --limit 20 --json
pmgr at --project my-project --at 2026-08-03T12:00:00+08:00 --json
```

- `current --json` 返回实时 `openWork`，同时保留原始 `nextSteps`、`nextTodoUids` 和实时 `nextTodos`；文本输出以 `[pinned]` 标记置顶工作。
- `history` 返回原始 `status`、`effectiveStatus`、`isCurrent`、`completedBy` 以及实时解析的 `nextTodos`。
- `at` 返回 `--at` 时刻及之前的原始历史快照，不解析实时 Todo 状态，也不回溯历史完成关系。

在不修改历史的前提下关联已完成的前置活动：

```bash
pmgr add --project my-project --status active --summary "部署验收通过" \
  --completes 12 --completes 15 --source agent --json
pmgr complete --entry 12 --by 18 --source agent --json
pmgr revoke-completion --entry 12 --by 18 --reason "验收仍在进行" --source agent --json
```

先查看 `history --project P --json`。只有在先前活动的全部承诺（含阻塞与下一步）均已解决时才建立完成链接；仅缺少 `completedBy` 无法证明工作尚未完成。完成链接要求同项目、后续活动发生时间严格更晚，且每个目标最多只有一个有效完成来源（替换前需先撤销）。重复添加相同有效链接是空操作。`add --completes` 原子写入快照和链接；完成标记依据当前证据，不受历史日期过滤影响。

### 本地 Web 看板（`pmgr serve`）与 REST API

```bash
pmgr serve                      # 默认监听 http://127.0.0.1:3000 并打开浏览器
pmgr serve --port 3000 --host 127.0.0.1 --no-open --json
```

提供的 JSON 接口：

- `GET /api/projects`（支持 `?query=...`）
- `GET /api/projects/:slug`
- `GET /api/history`（支持 `?project=...`、`?since=...`、`?until=...`、`?limit=...`、`?offset=...`）
- `GET /api/entries/:idOrUid`（前端直达路由 `/?entry=<uid>`）
- `GET /api/stats`
- `GET` / `POST /api/todos` 与看板操作接口

看板安全与行为边界：

- 看板写接口仅接受**同源 localhost JSON 请求**（校验 `Host` 与 `Origin`），请求体上限 **32 KiB**（大量转义的 JSON 可能在未超出 8,000 码元正文限制时返回 `413`）。
- 在看板新建 Todo 不会自动置顶（置顶需通过新快照）；活动卡片上的 **Mark completed** 会追加一条跟进快照，不会把整个项目或其 Todo 标为完成。看板暂未提供 `startAt`/`dueAt`/`content` 的编辑控件，但后端接口会完整保留这些字段。

### 备份、导入导出与迁移

#### 完整备份 vs 可移植导出

- **一致性完整备份（推荐）**：`pmgr export` 只导出可移植的 `entries`、`completions` 和 `todos`（v2–v5），**不包含项目的 `displayName`、`description`、`notes` 以及仅含元数据的项目**。如需完整备份整个账本（含项目元数据与 WAL 中已提交数据），请使用以只读方式打开源库的 SQLite 在线备份（先确认 `$DB` 为目标账本且 `$BACKUP` 为新文件）：
  ```bash
  sqlite3 -readonly "$DB" ".backup '$BACKUP'"
  ```
  仅在停止所有写入进程与服务（`pmgr serve`、`pmgr mcp`）并关闭连接后，才适合直接做文件级复制；**切勿在写入活跃期间逐个复制 `.sqlite` + `-wal` + `-shm` 文件**。
- **可移植导出与导入**：
  ```bash
  pmgr export --format jsonl > project-statuses.jsonl
  env -u PMGR_REMOTE_URL PMGR_DB_PATH=/absolute/path/restored.sqlite pmgr import project-statuses.jsonl
  # 使用同一明确目标的 --file 形式：
  env -u PMGR_REMOTE_URL PMGR_DB_PATH=/absolute/path/restored.sqlite pmgr import --file project-statuses.jsonl --json
  ```
  导出按从旧到新排序并去除内部自增 `id`（按是否含 Todo/引用输出 v2–v5 bundle，含 Todo 的导出采用 v5，即使为 null 也必须包含 `startAt`/`dueAt`/`content` 字段）。`import` 兼容旧版对象/数组/JSONL 与 v2–v5 bundle，先全量校验、拒绝未知字段/冲突/悬空或跨项目引用，并在单事务内原子写入；重复导入同一份 bundle 幂等。应恢复至全新数据库；独立迁移的旧版副本可能具有不同 UUID，冲突记录或分歧的事件链会被拒绝。
  > [!WARNING]
  > 对持久化账本写入 Todo 排期/正文前，请先备份、构建/升级新版代码并重启所有写入进程与看板。旧版本（`< 0.5.3`）虽然能打开已迁移数据库，但导出时会静默丢失 `startAt`/`dueAt`/`content`，不能将其导出结果当作完整备份。

#### 只读防呆与 `pmgr migrate`

只读 CLI 命令（`next`、`current`、`todos`、`projects`、`list`、`history`、`at`、`export`）以 `readonly: true, fileMustExist: true` 打开文件型数据库，不自动建库也不跑迁移。缺失、空文件（0 字节）、表结构不完整、旧 schema（`< 6`）或新 schema（`> 6`）错误均会标明解析后的路径（缺失与空文件还会标明路径来源）。WAL 模式下，即使只读查询也可能需要访问 WAL/SHM 旁路文件或在父目录创建它们的权限。

就地升级旧版已有账本（不新增业务记录）：

```bash
pmgr migrate --json
```

### 命令速查表

| 命令                | 用途                                       | 常用选项                                                                                                                                                                                                                         |
| ------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `add`               | 追加状态快照（并可选置顶/关闭 Todo）       | `--project`、`--summary`、`--status`、`--progress`、`--next`、`--next-todo`、`--done-todo`、`--cancel-todo`、`--replace-next`、`--completes`、`--blocker`、`--decision`、`--tag`、`--at`、`--source`、`--external-ref`、`--json` |
| `current`           | 查看各项目最新状态与未完成工作             | `--project`、`--json`                                                                                                                                                                                                            |
| `next`              | 跨项目标准每日待办清单（置顶优先）         | `--project`、`--json`                                                                                                                                                                                                            |
| `todos`             | 列出 Todo                                  | `--project`、`--status open\|completed\|cancelled`、`--json`                                                                                                                                                                     |
| `todo-add`          | 独立创建 Todo（支持未归属、排期与正文）    | `--title`、`--project`、`--entry`、`--start-at`、`--due-at`、`--content`、`--json`                                                                                                                                               |
| `todo-update`       | 原地编辑 Todo 标题、正文、时间、状态、项目 | `--uid`、`--title`、`--content`、`--start-at`、`--due-at`、`--clear-*`、`--status`、`--project`、`--json`                                                                                                                        |
| `todo-convert`      | 将旧版字符串 `nextSteps` 转换为 Todo       | `--entry` + `--index`、`--project`、`--all`、`--json`                                                                                                                                                                            |
| `projects` / `list` | 列出或模糊搜索项目                         | `--query`、`--json`                                                                                                                                                                                                              |
| `set-project`       | 设置或清空项目显示名称、简介与长期备注     | `--project`、`--display-name`、`--description`、`--notes`、`--clear-description`、`--clear-notes`、`--json`                                                                                                                      |
| `history`           | 按时间倒序查看历史快照                     | `--project`、`--since`、`--until`、`--limit`、`--offset`、`--json`                                                                                                                                                               |
| `at`                | 查看指定时间点及之前的原始快照             | `--project`、`--at`、`--json`                                                                                                                                                                                                    |
| `complete`          | 将已完成活动关联到已有后续快照             | `--entry`、`--by`、`--reason`、`--source`、`--json`                                                                                                                                                                              |
| `revoke-completion` | 追加撤销一条活动完成关联                   | `--entry`、`--by`、`--reason`、`--source`、`--json`                                                                                                                                                                              |
| `import`            | 原子导入 JSON/JSONL 记录或 bundle          | `<file>` 或 `--file`、`--json`                                                                                                                                                                                                   |
| `export`            | 导出可移植的快照、完成事件与 Todo          | `--project`、`--format json\|jsonl`                                                                                                                                                                                              |
| `migrate`           | 就地执行已有账本的 schema 迁移             | `--json`                                                                                                                                                                                                                         |
| `serve`             | 启动本地 Web 看板与 REST API               | `--port`、`--host`、`--open`、`--no-open`、`--json`                                                                                                                                                                              |
| `mcp`               | 启动 MCP 服务（`--stdio`/`--http`）或桥接  | `--stdio`、`--http`、`--remote <url>`、`--host`、`--port`、`--init`、`--json`                                                                                                                                                    |

## 搭配 AI Agent 使用

### 方式 A：Agent Skill + CLI（推荐，适用于带终端的 Agent）

具备终端执行能力的 Agent（Codex、Claude Code、Antigravity 等）推荐直接调用 `pmgr` CLI，无需在各个客户端里逐个注册 MCP。

安装分为**两步**：

1. 安装 `pmgr` CLI 可执行文件（`0.7.0+` 使用 `npm install --global project-mgr`，或从源码构建）。
2. 通过 [skills CLI](https://skills.sh/docs/cli) 安装 Agent Skill 说明文档（注意：`npx skills add` **只安装 `SKILL.md` 说明，不会安装 `pmgr` 命令本身**）：
   ```bash
   npx skills add deanplus/project-manager
   ```

安装后重启或重新加载 Agent，即可用 `$project-mgr`（Codex）或 Skill 菜单配合自然语言使用：

```text
使用 $project-mgr 查看 my-project 的当前状态和未完成待办。

使用 $project-mgr 记录 my-project 的状态：active；已完成 API 重构；
下一步补充集成测试。
```

**为何 `SKILL.md` 禁止未经授权的 `npx` 临时下载**：无人值守的 `npx --yes` 可能静默切换版本（例如回退到忽略 `config.env` 和 `PMGR_REMOTE_URL` 的 `<= 0.6.0` 旧版本）、在离线/沙箱环境中拉取原生依赖 `better-sqlite3` 失败，或触发意外的 schema 升级。缺少 `pmgr` 或能力不足时，Agent 会先停下来询问你是安装/升级还是显式授权一次 `npx` 运行，并在操作账本前对**实际调用的可执行命令**执行 `--help` 能力检查。详见 [skills/project-mgr/SKILL.md](skills/project-mgr/SKILL.md)。

### 方式 B：局域网 / 多设备共享账本

如果希望在局域网主机（如 Mac mini）维护唯一 SQLite 账本、由多台电脑访问：

#### 1. 在账本主机启动 Streamable HTTP MCP 服务（`pmgr mcp --http`）

npm `0.6.0` 及以上版本已支持：

```bash
# 先生成字面量随机 Token（Node --env-file 不执行 shell 替换）
openssl rand -hex 32

# 写入主机的 0600 环境文件（例如 ~/.config/project-mgr/mcp.env）：
# PMGR_DB_PATH=/Users/<user>/.local/share/project-mgr/project-mgr.sqlite
# PMGR_MCP_HOST=192.168.x.x
# PMGR_MCP_PORT=3100
# PMGR_MCP_TOKEN=<字面量64位十六进制Token>

/absolute/path/to/node --env-file=/Users/<user>/.config/project-mgr/mcp.env \
  /absolute/path/to/project-mgr/dist/cli.js mcp --http
# 仅在有意初始化全新账本时附加 --init。
```

安全与协议边界：

- **默认监听**：`127.0.0.1:3100`（`--host` / `PMGR_MCP_HOST`、`--port` / `PMGR_MCP_PORT`）。绑定非回环地址时必须设置不少于 32 位可打印非空白 ASCII 的 `PMGR_MCP_TOKEN` 且使用文件型 `PMGR_DB_PATH`（禁止 `:memory:`），否则失败关闭。静态 Bearer Token 属于私有部署约定（非 MCP OAuth 2.1）；明文 HTTP 仅限可信局域网或搭配 TLS/Tailscale 使用。
- **端点与协议**：提供 `POST /mcp`、`DELETE /mcp` 以及轻量级 `GET /health`（`SELECT 1` 探活，不暴露库元数据）。协商 Streamable HTTP 版本 `2025-11-25`、`2025-06-18`、`2025-03-26`（`2024-11-05` 仅限 stdio）；`GET /mcp` 返回 `405`（`Allow: POST, DELETE`），带浏览器 `Origin` 头的 `/mcp` 请求返回 `403`。

#### 2. 在客户端机器配置原生 CLI 远程模式

> [!IMPORTANT]
> **版本说明**：原生 CLI 远程模式（`config.env` / `PMGR_REMOTE_URL`）需要 **`project-mgr` 0.7.0+**（或通过 `pnpm install --frozen-lockfile && pnpm build` 从源码构建）。旧版本（`<= 0.6.0`）会忽略 `config.env`、`PMGR_CONFIG_PATH` 与 `PMGR_REMOTE_URL`。执行远程或基于配置文件选择账本的命令前，请先确认**实际调用的命令**执行 `--help` 时同时列出 `PMGR_REMOTE_URL` 与 `PMGR_CONFIG_PATH`。

使用支持远程 CLI 的构建后，全部 13 个日常读写命令（`current`、`history`、`next`、`todos`、`projects`/`list`、`at`、`set-project`、`add`、`todo-add`、`todo-update`、`todo-convert`、`complete`、`revoke-completion`）只需一个配置文件即可直连 `pmgr mcp --http`，无需在各个 AI 客户端中配置 MCP。

创建新的权限为 `0600` 的 `~/.config/project-mgr/config.env`（可用 `PMGR_CONFIG_PATH` 覆盖路径）。若配置文件已存在，请先核对目标，并在编辑前设置权限为 `0600`；`umask` 不会改变已有文件的权限。

```bash
(umask 077
mkdir -p ~/.config/project-mgr &&
set -C &&
cat > ~/.config/project-mgr/config.env <<'EOF'
PMGR_REMOTE_URL=http://192.168.x.x:3100/mcp
PMGR_MCP_TOKEN=<字面量64位十六进制Token>
EOF
)
```

也可以在 `config.env` 中写绝对路径 `PMGR_DB_PATH=/absolute/path/to/project-mgr.sqlite` 指向本地 SQLite，或通过环境变量按次覆盖（`PMGR_DB_PATH` 切本地，或 `PMGR_REMOTE_URL` + `PMGR_MCP_TOKEN` 切远程）。

规则与边界：

- **优先级与凭据同源绑定**：同时设置 `PMGR_DB_PATH` 与 `PMGR_REMOTE_URL` 会失败关闭；显式 `PMGR_DB_PATH` 会跳过 `config.env` 与 `PMGR_CONFIG_PATH`（确保隔离测试稳定）。`PMGR_REMOTE_URL` 与 `PMGR_MCP_TOKEN` 严格同源绑定（`config.env` 不会借用环境变量中的 `PMGR_MCP_TOKEN`，环境变量 `PMGR_REMOTE_URL` 也不会读取 `config.env` 中的 Token）。
- **配置安全与运行时校验**：请始终为 `config.env` 设置 `chmod 600`，且明文 HTTP 仅限可信局域网或搭配 TLS/Tailscale 使用。运行时加载器强制执行结构校验（必须为普通文件、`<= 64 KiB`、合法 UTF-8、仅允许 `PMGR_REMOTE_URL`/`PMGR_MCP_TOKEN`/`PMGR_MCP_MAX_RESPONSE_BYTES`/`PMGR_DB_PATH`、拒绝未知键/重复键/相对 `PMGR_DB_PATH`，且默认路径上的悬空软链会失败关闭）；注意程序在运行时不会校验 POSIX 权限位。
- **不自动重试写操作**：每次远程 CLI 调用建立短生命周期 MCP 会话、单次执行工具调用、校验必要返回字段并在 `finally` 中尝试 `DELETE` 清理会话。提交前被拒（`401`/`403`/`413`/参数校验错误）直接报错；写操作发出后的网络/超时/`5xx`/响应异常会报告写入结果不确定且不自动重试。
- **远程模式边界**：远程 `add` 拒绝 `--description`/`--notes`（请单独使用 `pmgr set-project`，元数据和快照分属两次事务）；可选远程 `--project` 遵循服务端 slug 校验且请求体受 128 KiB MCP 上限约束；本机账本专用命令（`import`、`export`、`migrate`、`serve`）在远程模式下失败关闭，请在账本主机运行或显式传入 `PMGR_DB_PATH` 并取消设置 `PMGR_REMOTE_URL`。`pmgr --help`、`pmgr --version` 与 `pmgr mcp` 不读取 `config.env`；使用 `pmgr mcp --stdio` 或 `--http` 时请显式设置主机上的 `PMGR_DB_PATH`。

### 方式 C：无终端权限的桌面 GUI 客户端（`pmgr mcp`）

适用于不能执行本地命令的沙箱桌面端（例如 macOS Gemini App：**Custom > Connected Apps > + Custom > Local MCP**）：

- **本机 stdio MCP（`pmgr mcp --stdio`）**：
  ```bash
  # 环境变量：PMGR_DB_PATH=/absolute/path/to/project-mgr.sqlite
  /absolute/path/to/node /absolute/path/to/project-mgr/dist/cli.js mcp --stdio
  ```
  请显式配置 `PMGR_DB_PATH` 以防重定向的 `$HOME` 选中错误账本。默认在库缺失或需迁移时失败关闭（仅初始化全新库时传 `--init`）。全部 14 个 MCP 工具复用同一套领域与 SQLite 事务逻辑（`add_status` 要求显式传 `status` 并返回 `{ entry, inserted }`）。
- **远程 stdio-to-HTTP 桥接（`pmgr mcp --remote <url>`）**（不打开任何本地 SQLite）：
  ```bash
  # 环境变量：PMGR_MCP_TOKEN=<字面量Token>（可选 PMGR_MCP_MAX_RESPONSE_BYTES，默认 16 MiB）
  /absolute/path/to/node /absolute/path/to/project-mgr/dist/cli.js mcp --remote http://192.168.x.x:3100/mcp
  ```
  面向 JSON 响应的 Streamable HTTP 服务（`pmgr mcp --http`，非 SSE 流式服务），禁用 HTTP 重定向、严格校验 JSON-RPC 2.0，并仅在服务端确认 `404` 会话过期时透明恢复一次（不重试超时或 `5xx`）。

## 从源码构建与开发

需要 **Node.js 22+** 与 **pnpm 10.30.2**。

```bash
pnpm install --frozen-lockfile
pnpm build
```

如需本地开发配置，`.env_sample` 提供数据库路径与看板端口示例。仅在 `.env` 尚不存在时将其复制为 `.env`；`.env` 已被 Git 忽略。`pnpm start`（运行构建产物 `dist/cli.js`）和 `pnpm pmgr`（通过 `tsx` 直接运行源码）会加载根目录 `.env`，且 shell 环境变量优先级更高。`.env` 中的路径请写字面量绝对路径（不展开 `~` 或 `$HOME`）。

```bash
pnpm start --help
pnpm pmgr --help
```

### 验证脚本

```bash
pnpm typecheck
pnpm lint
pnpm format-check
pnpm test
pnpm coverage
pnpm build
```

自动化测试使用内存库或临时 SQLite 文件，并通过 `test/setup-env.ts` 清除环境中的远程/配置变量。`PMGR_DB_PATH=:memory:` 仅适用于单条命令，跨进程无法持久化。

更多内部存储结构、迁移 1–6、可移植 bundle 格式（v2–v5）、carry 语义及固定 UID 重试限制（L2/L3），请参阅 [Architecture 文档](https://github.com/deanplus/project-manager/blob/main/docs/architecture.md)（源码仓库本地路径 `docs/architecture.md`）。
