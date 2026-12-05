# Pegas V3 精简架构与重构实施规格（`docs/v3-slim-architecture.md`）

> 2026-12-04 评审修订。本文描述 V3 目标与实施顺序，交付证据记录在 [V3 验收清单](v3-acceptance-checklist.md)。[总体架构](architecture.md)记录当前已交付行为。
>
> V3 聚焦单用户常驻 Personal Agent 的通用能力。先验证完整的新执行路径，再移除被替代的执行器和历史功能。

## 1. 定位、北极星与边界

### 1.1 核心定位
Pegas V3 是以 **Electron 桌面端为主用入口、Telegram 为移动端入口、Web UI 为调试入口**的单用户常驻 Personal Agent Harness。核心控制面与执行面彻底解耦：
- **Router（控制面）**：极简、盲眼、低延迟，只负责意图归属与任务映射；
- **Worker（执行面）**：统一收口为 **`pi --mode rpc` + 专属 `pegas-extension.ts`** 单一主力引擎，经 Local Bridge 按需挂载 **Playwright MCP**、**`trycua/cua` Driver MCP** 与用户自建 **`SKILL.md`**。

### 1.2 能力边界（元能力 vs. 业务用例）
- **Pegas 核心只构建通用元能力**：控制面路由、单引擎 RPC 调度、外部 MCP 传输、Playwright/CUA 接入、确定性安全门控、记忆分层、以及 **Skill 热加载与对话内自沉淀**。
- **具体业务场景不内置写死**（如视频下载整理、文章抓取翻译、Office 修改、Todo 提醒），仅作为北极星验收用例（Acceptance Cases），由用户在实际使用中按需创建并沉淀到 `~/.pegas/skills/`。

### 1.3 唯一真实检验标尺（北极星）
1. **主力开发实战**：端到端协助完成主力服务端项目开发（并行任务、`git worktree` 隔离、测试与 UI/接口验收）。
2. **日常个人事务闭环**：通过外部 MCP（Playwright / `cua-driver`）与用户自建 Skill，在桌面端/Telegram 顺滑跑通视频下载整理、文章翻译分析、Office 修改与定时提醒。
3. **自我迭代闭环**：将 Pegas 自身作为普通 Project 进行需求开发、验收与外部脚本升级。

## 2. 模块 0：物理减法与干净建库

V2 SQLite 中的事项、Run、审批、提醒、调度、记忆和设置均按测试数据处理。V3 切换时可清除旧库，使用单一初始 schema 建库。保留用户手写的 `~/.pegas/memory/manual.md`、`~/.pegas/skills/`、`~/.pegas/tools/`、`~/.pegas/registry.yaml`，以及项目目录和仓库。模型与通道配置在 V3 首次启动时重新设置。

开发验证使用临时数据目录。实际切换时先停止服务，确认取得数据目录的独占使用权，再执行一次明确的 V3 重置。普通启动识别旧 schema 并提示重置，重复启动已经初始化的 V3 时继续读写原库。V3 smoke 校验预期 schema，旧库历史迁移与只读访问从验收范围移除。

### 2.1 物理删除清单
1. **数据库与存储层**：
   - 将现有 12 份历史迁移（`001_initial.sql` ~ `012_perf_indexes.sql`）合并重写为 **1 份干净的 `001_v3_initial.sql`**。移除 `desk_*`、`observe_audit_logs`、`run_feedback`，保留续跑、轮次归属与交付仍使用的 Run 关联字段。
   - 物理删除 `server/src/storage/repositories/desk-repo.ts`、`feedback-repo.ts`。
2. **冗余执行器与错位风控**：
   - 先将 `resolveStandardProviderSpec` 从 `server/src/executor/adapters/dsh-adapter.ts` 抽离到 `server/src/executor/llm-binding.ts`；
   - 物理删除 `dsh-adapter.ts`、`dsh-delivery.ts`、`claude-code-adapter.ts`、`codex-adapter.ts`、`builtin-agent-adapter.ts`、`builtin-guard-helper.ts`、`builtin-tools.ts`、`server/src/domain/auto-guard.ts`、`server/src/domain/taint-tracker.ts`；
   - `ExecutorRegistry` 仅保留 `pi`（及单测用 `mock`），所有默认配置与调度器统一收口为 `'pi'`，不保留旧 `executor_id` 回退逻辑。
3. **低频后端模块与路由**：
   - 物理删除 `desk-runner.ts`、`desk-watcher.ts`、`routes-desk.ts`、`routes-feedback.ts`、`routes-message-edit.ts`、`team-bus-mcp.ts`。审批参数锁先接入模块 4 的审批事务，完成等价回归后清理被替代的旧入口；
   - 清理 `server/src/index.ts` 与 `routes-v23.ts` 中对应的启动、恢复与路由注册。退役旧入站 HTTP 端点 `/mcp/hub/:runId` 与 `/mcp/team/:runId`，Worker 工具由 Local Bridge 按当前 Run 鉴权。
4. **前端冗余视图与旧测试**：
   - 物理删除 `DeskPage.tsx`、`GlobalTaskMap.tsx`、`SingleTaskCausalMap.tsx`、`RunLineageList.tsx`、`RunFeedbackBar.tsx`、`ProfileVersionPanel.tsx` 及关联路由/侧栏入口；
   - 删除只针对下线功能的测试，保留并迁移仍适用的事务、权限和恢复回归。更新 `test/architecture-guard.test.ts` 与 `scripts/checks/ratchets` 基线。

### 2.2 明确保留的核心地基
- `~/.pegas/` 物理隔离目录（绝不向用户物理仓库写内部元数据）
- `L1 manual.md`（人写、系统只读）+ `L2 pinned.md`（SQLite 单向原子重渲染）+ Tombstone 墓碑防复活 + `until` 时效记忆
- 单进程模块化 + SQLite WAL 单一事实源 + `git worktree` 隔离 + `progress.md` 断点 + `3 + 1` 人类优先并发槽位 + 500 行单文件架构红线

## 3. 模块 1：控制面与路由瘦身

### 3.1 Router 与 Worker 职责红线
| 维度 | Router（控制面） | Worker（`pi --mode rpc`） |
| --- | --- | --- |
| **上下文读取** | 仅读轻元数据：`Active Projects` + `Active & Recent Tasks` 摘要 + 最近几轮对话（保持 `< 2k tokens`） | 读深度环境：`worktree` 代码、`manual.md`/`pinned.md`、`memory_search`、Playwright DOM、CUA 截屏 |
| **问题澄清** | 仅做**路由级澄清**（`confidence < 0.72` 分不清归属时反问 1 句，不自动落库任务） | 做**业务/技术级澄清**（先只读探索环境，确认存在真实歧义后再调 `pegas_ask_clarification` 挂起 `clarifying`） |
| **Skill / 工具选择** | 不猜 `suggestedSkills` | 由 `pi` 按 `~/.pegas/skills/*/SKILL.md` frontmatter 原生渐进加载 |
| **工作区与能力绑定** | 仅产出 `projectId` | 由确定性代码按 `projectId` 是否绑定 Git 仓库决定 `git_worktree` 与默认挂载能力 |

### 3.2 契约瘦身（`packages/contracts/src/router.ts`）
将 **Stage 0 确定性命令** 与 **Stage 1 LLM 决策** 拆为独立类型；LLM Router 降维为 **3 选 1**，删除 `direct_reply`、`manage_meta`、7 种 `subAction` 与 `SUB_ACTION_ALIASES`：

```ts
export const DeliveryIntentSchema = z.enum(['steer', 'append', 'supersede']);

export const Stage0CommandSchema = z.discriminatedUnion('command', [
  z.object({ command: z.literal('list_tasks') }),
  z.object({ command: z.literal('list_waiting') }),
  z.object({ command: z.literal('stop_all') }),
  z.object({ command: z.literal('cancel_task'), taskId: z.string().min(1) }),
]);

export const RouterDecisionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('chat'),
    confidence: z.number().min(0).max(1),
  }),
  z.object({
    action: z.literal('create_task'),
    projectId: z.string().nullable(),
    title: z.string().min(1).max(80),
    goal: z.string().min(1),
    upstreamTaskIds: z.array(z.string()).default([]),
    confidence: z.number().min(0).max(1),
  }),
  z.object({
    action: z.literal('continue_task'),
    taskId: z.string().min(1),
    instruction: z.string().min(1),
    confidence: z.number().min(0).max(1),
  }),
]);
```

- `POST /v1/messages` 新增显式参数 `deliveryIntent?: 'steer' | 'append' | 'supersede'`（默认 `'steer'`），由前端输入框直接透传；
- `action: 'chat'` 直接由服务端 `LlmClient` 轻量流式直出，不拉起 `pi` 子进程；
- `confidence < 0.72` 时持久化一条路由澄清记录，绑定原消息、附件和回复标识，发出 1 句追问。收到对应回复后，服务端一次性消费该记录，再执行 `create_task` 或 `continue_task`。路由澄清允许没有 Task 或 Run。
- 从主对话识别出继续指令时，若已达到通过首批语料校验的置信门槛，且只有一个可投递目标，直接投递并显示事项名称、投递状态和详情入口。目标冲突或无唯一候选时复用来源绑定的澄清卡，原模型分数保留在路由诊断中。仅查询进度、结果或产物时，从现有事项读取。需要澄清时，持久化只读意图，确认归属后也只查询。用户在聊天中确认交付时，引导在事项详情点击「验收」。
- 连续自动路由在取得下一条快照前，等待前一条的结果提交。分类、聊天生成和实时插话回执均在 SQLite 事务外，显式目标与管理命令仍走确定性入口。
- Worker 澄清绑定既有 Task 和当前挂起 Run。桌面卡片与 Telegram 回复把同一澄清 ID 交给服务端，服务端校验来源和状态后原子消费，并提交续跑。陈旧回复返回已处理或已失效。同一用户同时有多个待回复事项时，未绑定的文本进入普通路由。
- 桌面和 Telegram 的一次发送都绑定稳定的消息标识。请求已提交但回执丢失时，重试返回原消息和处理结果，保持任务、Run 和附件引用只有一份。使用相同标识提交不同内容时返回冲突。

### 3.3 Stage 0 直通 Fast Path（`server/src/domain/router.ts`）
确定性入口直接转发，LLM 调用次数为零。
1. 斜杠命令：`/tasks`、`/waiting`、`/stop`（触发全局急停）、`/cancel <taskId>` → 返回 `Stage0Command`；
2. 显式任务绑定：聚焦态 `explicitTaskId`、回复卡片 `replyToTaskId` 和文本 `#<taskId或标题>` 提供目标。唯一且一致的目标可直接绑定。重名或不一致时让用户选择。绑定目标后仍区分读状态和发执行指令。
3. `@项目名` 或隐式项目名仅做提取，作为提示传给 Stage 1。

Telegram 先验证私聊所有者，再识别精确命令。命令优先于卡片回复。急停同步调用本地控制并保存 Stage 0 回执。回复已绑定 Run 的旧卡时，执行指令需要当前 Run 仍匹配，进度或结果查询仍可读取当前事项。Telegram 回执显示实际的排队或插话状态。

### 3.4 确定性状态迁移表（新增 `server/src/domain/task-transition.ts`）
绑定事项后的普通执行指令由 `resolveContinueTransition()` 按当前状态判定。已经绑定的 Worker 澄清答复使用独立决策事务。

| 当前 `task.status` | 附加条件 | 迁移结果 | 行为 |
| --- | --- | --- | --- |
| `waiting_approval` | 用户发来调整方案的新指令 | 显示改方向确认 | 保留当前审批，等用户点击「放弃这次申请并按新指令继续」 |
| `waiting_approval` | 其他执行指令 | `reject_paused` | 提示处理当前审批 |
| `waiting_continue` | 任意执行指令 | `reject_paused` | 提示处理预算卡 |
| `queued` | 任意 | `append_queued` | 追加指令到待执行队列 |
| `running` | 有附件且非 `supersede` | `append_running` | 排队等本轮结束自动拉起下一轮 |
| `running` | `deliveryIntent === 'supersede'` | `supersede_rerun` | 中止旧 Run 并重启新 Run |
| `running` | `deliveryIntent === 'append'` | `append_running` | 写入 followup 队列，本轮结束后接续 |
| `running` | 默认（`deliveryIntent === 'steer'`） | `steer_running` | **经 `pi --mode rpc` 实时注入当前 Turn**（句柄已退场则自动降级 `append_running`） |
| `clarifying` | 回复对应当前澄清记录 | `answer_clarification` | 提交答复并创建同一事项的续跑 Run |
| `clarifying` | 缺少或不匹配澄清 ID | `require_clarification_reply` | 引导用户选择正确的澄清卡 |
| `completed` / `failed` / `cancelled` | `mergedAt != null` | `spawn_derived_task` | 自动开新 Task 并挂载 `upstreamTaskIds` |
| `completed` / `failed` / `cancelled` | `mergedAt == null` | `reopen_in_place` | 保留事项 ID 并复用可用工作区，工作区缺失时走重建流程 |

`mergedAt` 沿用 Pegas 的应用验收标记。Worker 交付后显示「待验收」。用户在事项详情页点击「验收」才更新该标记。开发事项和个人事务共用这条续办规则。Git 合并状态独立核验。

服务端在写入执行指令或派发时校验当前事项状态与预期 Run。显式投递遇到轮次切换时返回状态变化，进度查询读取当前轮次。Run 已结束且无替代 Run 时，走已声明的排队接续流程。

### 3.5 `RunManager` 依赖收口
将 `server/src/executor/run-manager.ts` 的 16 个构造函数参数收口为 4 组结构化依赖（`stores`、`runtime`、`workspace`、`control`）。移除 `team` 模式和谱系树专属展示逻辑，将审批收口到统一事务。

## 4. 模块 2：单一主力执行引擎（`pi --mode rpc` + `pegas-extension.ts` + Local Bridge V3）

### 4.1 独立子进程 RPC 模式（`server/src/executor/adapters/pi-rpc-adapter.ts`）
正式服务启动后默认使用 Pi RPC。开发和验收可以在临时数据目录用 `PEGAS_V3_PI_BIN` 指定 Pi 1.7.0 可执行文件。候选通过现有事项入口使用 Pi RPC，当前模型绑定采用 OpenAI Chat Bearer。候选 Git 事项显式加载 Pegas 的目录列表、读取和按版本编辑，关闭 Pi 内置工具和自动发现。文件操作由 Local Bridge 验证工作区、Run、预算和权限。已登记项目检查由服务端在交付前对只读来源的容器副本运行，配置与回收见 [运行架构](architecture.md)。审批入口按本章后续规格接入。

- **选型理由**：独立子进程、进程组和 `worktree` 限制执行器故障的影响范围。RPC 提供运行中插话与用量事件。
- **首批模型配置**：用日常使用的一套模型或网关作为必过项。Phase 0 在本地确定并记录 Router/聊天和 Pi Worker 分别使用的协议、模型和 Pi 版本，凭据走本机配置。用同一套配置验收闲聊、真实执行、审批续跑和用量入账。其他协议按实机证据逐项声明支持。
- **启动参数**：
  ```bash
  pi --mode rpc \
    -e ~/.pegas/runtime/pegas-extension.ts \
    --agent-dir ~/.pegas/executors/pi/project-<projectId>/agent \
    --session-dir ~/.pegas/executors/pi/project-<projectId>/sessions \
    --provider <providerKey> --model <modelId> \
    [--session-id <executorSessionRef>]
  ```
- **关键避坑**：
  - RPC 使用严格 `\n`（LF-only）JSONL 分帧，**严禁使用 Node `readline`**（会在 `U+2028`/`U+2029` 误断行）；手写纯 `\n` Buffer 分帧器或复用官方 `RpcClient`。
  - RPC `prompt` 提供附件 ID、名称和类型。Pi 用 `read_attachment` 读取当前 Run 绑定的 UTF-8 文件正文，按页返回经脱敏的文本。主工作区、次目录和附件授权各有边界，续跑只继承前轮已有输入以及本次明确附带的文件。
  - Phase 0 实测候选 Pi 版本的工具串行设置、挂起与退出事件顺序、Session 恢复、`steer` 送达事件和 `usage` 字段。将版本与实际命令写入验收证据。
  - 初版单个 Run 内串行执行工具，不同事项按 `3 + 1` 槽位并行。运行中的插话由 Pi 接收后排队，已派发的同批工具可以继续执行。Pegas 在确认模型请求包含该指令且收到有效模型回复后显示已应用到本轮。确认尚未提交给模型的插话可转下一轮，送达结果不明时保留待确认。用户需要立即打断时可显式中止重跑。
  - 受信扩展在普通模型请求和 Session 摘要前去除内部标识。恢复 Session 时只保留已证实应用的历史插话。正常结束时先等已发送的插话 RPC 结算，再清查留在队列中的原事件。SQLite 提交后续 Run 时一次性认领其追加事件。审批续跑沿用同一交付轮的追加，显式改跑建立新轮，旧追加等待用户处置。

Pi 默认并行执行同一批工具，单个调用的 `terminate` 无法保证整批停止。长时间等待审批时，Pegas 将挂起状态交给服务端持久化，确认执行器退出后归还槽位。可对照 [Pi 工具事件](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md#tool-call-events)和 [Pi 插话协议](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc-commands.md#steer)。

Phase 0 用 Pi 1.7.0 验证了 `executionMode: "sequential"` 的受控工具。挂起提交后，适配器须中断当前执行并请求进程退出。单用 `ctx.shutdown()` 时，同批工具仍可能执行。已接收的插话可能在中断后留在 Pi 历史中，即使模型从未收到。Pegas 队列以实际投递证据为准。`agent_settled` 表示 Pi 已经处理完当前执行及其自动后续，`agent_end` 可以早于此事件。

### 4.2 `PEGAS_RUN_CAP_FILE` V3 凭证与 Local Bridge V3 契约
每次 Run 启动前通过 `0600` 一次性文件传递运行态能力与单次放行票据：

```json
{
  "socketPath": "~/.pegas/run/bridge.sock",
  "runId": "run-xxxxxxxx",
  "taskId": "task-xxxxxxxx",
  "projectId": "proj-xxxxxxxx",
  "secret": "<48-char-hex>",
  "workDir": "/path/to/worktree",
  "grantedDirs": ["/optional/extra/dir"],
  "initialTainted": false,
  "maxToolSteps": 40,
  "approvedGrants": [
    {
      "approvalId": "apr-xxxxxxxx",
      "toolName": "write",
      "argsDigest": "<sha256-of-canonical-args>"
    }
  ]
}
```

Local Bridge（Unix Domain Socket，`x-pegas-cap` 强鉴权 + `requireCurrentRun()` 校验）收口全部 Worker 回调端点：
- `POST /bridge/workspace`。同一入口绑定当前 Run 的预算、调用 ID 和回执。候选 Git 事项可调用 `list_dir`、`read_file` 和 `edit_file`，编辑需要在当前 Run 读取同一文件版本。记忆工具返回生效的个人及当前项目记忆和同项目已完成交付摘要。候选写入后需经用户在「记忆与项目」确认，确认前不可召回。外部事实仅在确认后按需检索，参与召回时登记污点。
- `POST /bridge/attachment`：按当前 Run 的附件 ID 分页读取至多 1 MiB 的 UTF-8 文本，或读取至多 3 MiB、每边至多 4096 像素的 PNG／JPEG。只读描述符、文件与目录身份和摘要须匹配上传收据。图片仅发给在模型设置中明确授权的当前 OpenAI Chat 模型，并在读取前记录事项污点。含图片的 Pi Run 使用内存会话。续跑或重试从已授权附件重建输入。PDF 和 Office 正文沿对应能力验收。
- 延迟跟进经当前 Run 的 `/bridge/workspace` 受控工具发起。审批锁定指令、工作区和触发时间。批准后进入已有持久调度，到期创建关联事项；
- `POST /bridge/request-approval`：在同一 SQLite 事务内提交挂起状态、审批记录、摘要数据和 Outbox；
- `POST /bridge/ask-clarification`：同样在 SQLite 内提交挂起状态、澄清记录、摘要数据和 Outbox；
- `POST /bridge/mcp/find-tools` 与 `POST /bridge/mcp/call-tool` 按当前 Run 的授权范围访问登记的工具。发现读取本地登记，合法调用由受管 MCP 连接派发，通用外部写入进入一次性审批。
- `POST /bridge/handback` 按当前 Run 已确认送达的用户插话引用记录退回。主对话提示用户打开来源事项，重新发送时明确去向。归属和附件沿用原投递。见 [EVO-02](tasks/evo-02-worker-handback.md)。

### 4.3 专属扩展 `server/src/executor/extensions/pegas-extension.ts`
挂载 Pi 官方 4 个生命周期 Hook：
- **`tool_call`** 通过受控入口检查 L0/L1/L2。遇到审批时阻止当前调用，向 Bridge 提交挂起申请，并由 Adapter 收敛当前执行。能力文件中的票据只作匹配提示，放行由服务端校验、认领并记账。
- **`tool_result`** 将可信状态反馈给 Pi，记录用量和工具步数。服务端代理在向模型交付可能受污染的结果前先提交污点，`pi.appendEntry()` 可保存一份上下文标记。
- **`session_compact`**：上下文压缩后重新锚定 `manual.md` 核心铁律、当前目标与 `tainted` 状态。
- **`agent_end`** 上报摘要候选。服务端校验当前 Run 后保存，进入同一进度投影路径。

向 Pi 注册 **5 组经 Local Bridge 通信的工具**。候选 Pi 的原生 MCP、扩展自动发现和其他独立工具入口由 Pegas 控制。需要服务端鉴权的 MCP 一律通过 Bridge 注册的入口，避免同一工具由两处配置并执行。
1. `pegas_memory`，内含 `search_memory`、`search_tasks` 和 `propose_memory` 操作
2. `pegas_ask_clarification`（调 `/bridge/ask-clarification` 后主动退出让位）
3. `pegas_schedule_followup` 用同一工具申请到期提醒或关联后台执行，审批卡展示具体动作。
4. `find_tools`（代理 `/bridge/mcp/find-tools`）
5. `call_tool`（代理 `/bridge/mcp/call-tool`，受 `tool_call` L1/L2 Hook 与 `resource-lock.ts` 统一管控）

### 4.4 单一写入者防竞态原则（Park-and-Resume）
- **SQLite 是权威状态源。** Local Bridge 使用预期 Run 和状态做条件更新，同一事务提交挂起、决策记录、摘要及 Outbox。任务保存 `clarifying`，对应 Run 保存可恢复的挂起原因。API/SSE 在提交后才发布。事务失败时保持调用被拦截，按基础设施失败处理。
- **文件和通知在提交后生成。** `progress.md` 是按 Run 归属生成的可重建投影，由服务端原子替换。写文件失败时可重试或直接根据 SQLite 恢复进展。Pi Session 保存模型上下文，旧 Run 的回调无法覆盖当前状态和摘要。
- **先停止派发，再归还槽位。** 挂起提交后拒绝该 Run 的新工具调用，保留旧执行器所有权直到确认退出。RunManager 清理进程后释放槽位，依据当前 Run 和挂起状态忽略晚到终止事件。收到审批或答复后可以持久化续跑意图，等旧执行器退出才派发。若重启发现挂起轮次的旧进程组仍存在，全局暂停派发，原审批、澄清和已入队续跑保留。用户在桌面核实退出后恢复队列。

当前 Worker 澄清复用 Run 挂起和旧进程退出门禁。Run 的现有挂起状态配合 Task 的 `clarifying` 以及持久问题记录共同表达等待原因。详情独立读取当前轮次问题，时间线分页时仍在首屏显示。普通事项指令、直接重开和改绑按待答状态拒绝。明确答复或中止按同一当前轮次竞争；重复提交同一答复返回同一 Run 和答复事件。继续使用原 Run 的工作区和权限上限，原问题、已完成步骤、答复和附件引用随 SQLite 保留。

### 4.5 双层断点恢复
1. **一级恢复**。审批通过、附理由拒绝续跑、回答澄清、未验收事项重开时，先校验对应会话文件仍在本事项的受管目录且包含预期历史，再带原 `--session-id` 续接。Pi 对缺失的会话可以成功创建相同 ID 的空会话，服务端通过已保存的文件和历史区分续接与新建。
2. **二级兜底恢复**：切换模型/Provider 或 Session 损坏时，以 SQLite 中的当前 Run 和可信摘要创建新 Session。可用的 `progress.md` 提供补充上下文。续跑的污点和权限从服务端记录恢复。

已接入的 Pi 候选按事项分隔 Session 目录，并记录会话的模型绑定。文件缺失、损坏或绑定已变时，新会话读取服务端组装的进度摘要。恢复分支核对返回的会话 ID 与文件位置。

## 5. 模块 3：外部能力层（MCP Client + Playwright + `trycua/cua` + Skill 元能力）

### 5.1 外部 MCP 传输层（新增 `server/src/mcp/external-mcp-manager.ts`）
保留 `server/src/mcp/mcp-hub.ts` 的 `find_tools` / `call_tool` 折叠机制（保 KV-Cache），基于 `@modelcontextprotocol/sdk` 实现真实传输管理，并登记每个 `stdio` 子进程的 `pid/pgid` 供急停强杀：
- **`stdio` 懒启动模式**（主力：Playwright MCP、`cua-driver mcp`）：首次 `call_tool` 拉起，空闲 10 分钟回收，崩溃自动重连；
- **`streamable_http` 远程模式**：超时熔断，单 Server 故障静默降级。

首次启动的五秒界限覆盖传输、初始化 RPC 及最终通知。工具自身的处理时间另用相应请求时限。普通外部连接默认空闲 600 秒，在确认本地资源退出后释放连接。状态型 HTTP 空闲时向同一个登记地址尝试结束当前会话，等待超时会收口到本地关闭。异常断线后的新调用在同一启动时限内等待旧连接清理和替代连接握手。清理后复核当前 Run 和权限。已派发的写入结果按审批回执核对。账号浏览器的独占连接在调用结束后立即回收，凭据资料保留。CUA 空闲释放连接和窗口快照，同一 Run 仍绑定原应用，按键前重新观察。

### 5.2 `~/.pegas/registry.yaml` V3 风险元数据 Schema
扩展 `packages/contracts/src/worker.ts` 的 `McpServerConfigSchema`：

```ts
export const McpServerConfigSchema = z.object({
  transport: z.enum(['stdio', 'streamable_http']),
  command: z.string().optional(),
  args: z.array(z.string()).default([]),
  url: z.string().optional(),
  idleTimeoutSec: z.number().int().default(600),
  taintsRun: z.boolean().default(false),
  defaultRisk: z.enum(['read', 'write']).default('write'),
  writeTools: z.array(z.string()).default([]),
  exclusiveResource: z.enum(['none', 'cua', 'browser_profile']).default('none'),
  description: z.string().default(''),
});
```

通用 MCP 服务启用 `writeRequiresApproval` 后，当前 Worker 仍可查找并调用其 `readTools` 中明确登记的只读工具。工具同时列在 `readTools` 和 `writeTools` 时从工具目录排除。通用 stdio 和 Streamable HTTP 服务的已登记写工具只在可写档出现，目录条目标注需要批准。stdio 服务是用户登记并信任的本机程序，其启动及文件权限由宿主管理。

风险分类由服务端登记和校验。未知工具、缺失元数据、或服务无法验证的调用按受限能力处理，默认要求审批或禁用。模型传入的风险标记只作展示。持久化浏览器与桌面操作仍受同一策略与资源锁约束。

### 5.3 Playwright MCP（网页浏览首选）
- 接入 `@playwright/mcp`（`stdio` 懒启动，`taintsRun: true`）。
- 匿名读取候选通过 `registry.yaml` 的 `playwright.pages` 登记完整 HTTPS URL，在 profile 的 `mcp` 加入 `pegas-playwright` 后，只暴露 `pegas-playwright__read_page`。每个 Run 拥有单独的浏览器与临时 Context。Pegas 先校验完整 URL 与实际连接 IP，再以 GET 获取 HTML 或纯文本，浏览器呈现快照。HTTP 跳转的下一地址也须已登记。安装耗时单独计算，开发候选通过 `pnpm --filter @pegas/server browser:install` 将固定版本安装到数据目录。详见 [GW-06](tasks/gw-06-v3-playwright-browser.md)。
- **独立持久化 Profile（`~/.pegas/browser-profile/`）**：与日常主 Chrome 隔离；需登录态/2FA 站点由用户在桌面端一键打开该独立窗口手动登录一次，Cookie 自动留存，明文密码永不进模型上下文。
- 登录态候选在本地桌面的「浏览器」菜单打开窗口，首次使用时就地安装。返回 Pegas 点「完成登录并关闭」，服务确认进程组退出后才能给 Worker。Chromium 原生会话恢复保留会话 Cookie，站点继续决定有效期和登出。后台浏览器由断网的不透明空白页启动，避免重开登录时的缓存标签。凭据仅用于 `playwright.signedInPages` 登记的完整 HTTPS URL，需要给 Worker profile 单独配置 `pegas-browser-profile`。浏览器调试只使用内部管道，认证文档的响应由服务端读取，并在断网的空白页生成快照。跨源跳转、分区 Cookie 和页面脚本不进入这条认证读取链路。
- HTML 表单通过 `playwright.forms` 逐个登记。审批绑定账号标签、表单结构、同源页面与目标和全部业务字段。批准后复验登录资料、账户标记和实时配置。Chromium 生成的一次原生 POST 由受控出口校验并派发。授权防伪字段留在服务端内存，仅在同一登录会话刷新。沿用一次性外部写票据、停机和待核对恢复。
- **并发策略**：免登录只读抓取用无头临时 Context 可并发；带登录态操作对持久化 Profile 加单槽互斥锁。

### 5.4 `trycua/cua`（桌面操控兜底）
- 仅接入新版 **`cua-driver mcp`**（`stdio` 挂载，`taintsRun: true`，`exclusiveResource: 'cua'`；避开已废弃的 `cuabot`/`cua-agent`/`cua-computer-server`），在 macOS 上支持后台操控原生应用且不抢光标；预留高危任务切入 `Lume` VM 的扩展位。
- **三层能力降级铁律**：本地脚本 / 专用 CLI / 业务 MCP → Playwright MCP（DOM/Accessibility Tree） → `cua-driver mcp`（无 API 桌面软件或强反爬页面兜底）。
- Pi 的工具说明明确专用能力、Playwright 和原生桌面工具的选择顺序。目录在匹配关键词后按此顺序应用条数上限，同类保留 profile 登记顺序。当前桌面工具只开放显式授权的原生应用。
- GW-07 候选锁定签名版 CuaDriver 0.67.0。由本机配置授权 `pegas-cua` 和精确 bundle ID。一次 Run 只观察一个已打开的应用，并可在显式授权下按系统计算器的指定按钮。每次按键使用同一窗口的最新元素与树版本，随后重新观察确认结果。当前作用域为窗口文本与计算器临时状态，关闭全屏观测。工具调用或急停未确认时保持租约并阻止交接。daemon 与代理分别在启动前登记进程组，跨重启可复核已登记成员，旧的未知成员仍保持占用。其他 Run 的有效首次观察按请求顺序等待，在现有 Pi 时限内取得桌面时重新验证授权。等待中的调用随 Run 取消或急停终止。真实权限、鼠标焦点及全局热键等按 [验收清单](v3-acceptance-checklist.md) 验证。

### 5.5 Skill 生命周期元能力
- 将 `~/.pegas/skills/` 挂入 `pi` 技能目录，新增/修改 `SKILL.md` 下一轮自动热生效；
- 支持用户跑通某类场景后在对话中直接要求“沉淀为 Skill”，生成草稿并经 L1 持久化写审批后落盘；
- 保留 `~/.pegas/tools/` 隔离工具目录供用户按需安装外部 CLI。
- EX-09 候选仅将有效的 Pegas Skill 单文件复制到本轮私有目录。Pi 原生索引展示名称和描述，受管 `read` 仅能读取本轮精确位置。用户可用对话申请创建或替换完整 Skill，审批沿用现有卡片，并绑定原版本和完整内容。变更在下一轮生效，技能内容变化时从 SQLite 恢复续跑上下文。[EX-09](tasks/ex-09-v3-skill-lifecycle.md)

## 6. 模块 4：确定性安全门控、审批状态机与全局急停

### 6.1 确定性门控与权限预设

所有外部 MCP 调用由服务端代理授权。Pi 扩展负责把请求和结果接入这一策略。任意命令与子进程的文件、网络边界由宿主隔离强制执行。隔离可用前仅开放能在可信入口约束的结构化工具和受控测试命令，禁用自由 shell 与非受控 inline shell。

| 规则 | 行为 |
| --- | --- |
| L0 硬禁 | 保护凭据、系统安全配置、运行时和 SQLite 等禁区。按规范化路径和实际目标校验，覆盖符号链接、新文件的父目录和执行时的路径变化。高危操作直接拒绝，审批票据无法覆盖 L0。 |
| L1 审批 | 工作区外写入、Skill 或能力配置写入、定时任务创建或修改、对外提交与其他外部副作用。审批绑定具体操作。 |
| L2 污点 | 外部内容通过受控入口进入模型前，由服务端将污点持久化。受污点影响的外部写入、持久化修改和未经证明只读的命令必须审批。失败、换模型、丢失 Session、同一事项续跑或单次批准均保留污点。有疑义时保持限制。 |

| 权限预设 | 工作区读写与命令 | 联网与外部能力 |
| --- | --- | --- |
| `read_only` | 允许经验证的只读工具。禁用写入和无法验证为只读的命令。 | 允许已配置且验证为只读的能力，禁止外部写入。 |
| `ask`（默认） | 允许在工作区内常规读写和受控测试。额外写入与超出本档范围的受控命令需要审批。 | 已配置的可信只读能力可用，额外联网和外部副作用需审批。 |
| `workspace_auto` | 在默认档基础上允许项目显式预授权的额外工作区内命令。 | 外部副作用、持久化变更和 L2 仍需审批。 |

`manual.md` 由用户维护，各档仅允许 Agent 阅读和起草建议。Skill、能力配置和定时任务仍可按 L1 提交给用户确认。

权限预设保存到服务端。输入框确认保存后才发送。事项与排队指令在接收时记录权限上限，执行时与当前档取更严格的一档。已排队的多条追加指令同轮合批时使用其中最严格的上限。原指令重试与挂起续跑继承原轮上限。运行中切到只读时，工作区未变更的分析仍可交付，有待验证改动时保留 Diff 并显示原因。

浏览器和外部 MCP 继续使用启动时登记的工具范围。服务端可在运行中撤回授权，工具发现、派发以及结果返回前均复核当前登记。带登录状态的网页在每跳取 Cookie 前、解析目标地址后发送前再次核对授权。

V3 在 SQLite 按事项保存污点来源。浏览器、MCP 或图片内容交给模型前，服务端先登记来源。项目必需检查在固定镜像的无网络容器中使用只读源快照。带污点的事项须审批额外命令，即使项目已预授权。恢复或批准不会清除污点。V3 用确定性规则执行这条门控。见 [AO-05 联验](tasks/ao-05-v3-taint-recovery.md)。

### 6.2 审批闭环与防死循环状态机（`POST /v1/approvals/:id/resolve`）
| 用户动作 | 条件 | 状态迁移与行为 |
| --- | --- | --- |
| **批准 (`approved`)** | 当前挂起 Run 与用户看到的参数摘要匹配 | 同一 SQLite 事务记录审批决定、绑定到续跑 Run 的一次性票据和 `resume_child`。保持服务端污点。 |
| **附理由拒绝 (`rejected`)** | 当前审批且 `note` 非空 | 提交带拒绝理由的续跑 Run。保持原限制并要求调整方案。 |
| **放弃这次申请并按新指令继续** | 用户确认，审批仍待处理且属于当前挂起 Run | 同一 SQLite 事务使旧审批失效，并在同一事项中登记携带新指令的 `resume_child`。续跑保留原权限限制和污点，旧审批相关入口返回已失效。 |
| **直接中止** | 当前审批且显式选择中止 | 结束事项与挂起 Run、作废待决策记录、清理资源并经 Outbox 通知。 |

复用现有审批事务的当前 Run 校验、参数摘要校验和原子入队。票据绑定审批 ID、续跑 Run ID、规范化工具及参数，外部工具包含服务标识和目标。执行前由服务端条件认领。已完成动作可依可信结果核对，已认领但结果未知时显示待人工核对，避免静默重放。陈旧或并发决定返回权威结果，最多创建一次续跑。

通用 MCP 写入在 Bridge 挂起。批准后，续跑的 Pi 绑定成功且运行已登记时，由 Pegas 复核实时权限、当前事项和登记文件，握手结束后原子认领再派发一次。结果与事项污点同一事务落盘，模型以不可信数据读取脱敏回执。已认领但缺少可靠结果时，事项显示待核对。用户在目标服务核对后可清除本事项的写入限制，旧票据保持不可再次派发。重启可以仅恢复已落盘回执后的对话。Telegram 只能从绑定的「查看操作」消息核对并批准可完整预览的参数。

当前文件工具通过项目中已登记的次工作目录别名访问普通文件。V3 在该目录内编辑文件或改写受管工作区中的 `SKILL.md` 时，审批绑定原文件版本、路径、文件与父目录身份及完整替换片段。批准后，服务器在同一 `resume_child` 执行准确的已获批操作，再把结果交给 Pi。外部文件通过已校验的文件描述符写入，检查目标路径仍归属该描述符。写入中断或结果未提交时保留人工核对状态。Pi Session 和 `progress.md` 不可读时，续跑使用 SQLite 保存的审批摘要和已完成步骤。

改方向确认与批准、中止共用当前审批事务。主对话与事项详情的确认卡都显示对应的新指令。确认前原审批继续有效；确认后同一事项按新目标执行，原审批失效。重复确认返回同一个续跑 Run。若旧审批先被其他端处理，卡片显示当前状态，用户可以针对新的轮次重新决定。

续跑从原 Run 实际输入继承附件引用，并纳入新指令的附件。后续审批或预算续跑从 SQLite 取得已确认目标和引用，Pi Session 与进度文件丢失时仍以当前目标为任务正文。可访问的已登记次目录取原 Run 的别名、真实路径、目录身份与当前项目授权的交集，执行时继续检查实时撤销。旧版缺少次目录授权快照时，服务端仅能在确认同一目标、文件与父目录身份及版本后应用原精确票据。续跑 Worker 不获得快照缺失的目录权限。独立返工轮次使用本轮实际输入。

Telegram 的改方向确认绑定发起提案的私聊、原确认卡和原审批轮次。用户通过原通知回复「查看修改」后，Pegas 才展示符合该渠道隐私策略的文件修改预览。用户回复这次核对消息的「批准」才提交该审批决定。

### 6.3 资源独占锁、CUA 应用黑名单与三段式全局急停
- **单槽互斥锁**。`CuaService` 管理桌面租约，`PlaywrightProfile` 管理浏览器登录资料租约。每类资源同时只有一个持有者。
- **CUA 高危应用 Bundle ID 黑名单**（配置于 `registry.yaml` 默认内置，支持用户追加）：
  - 密码管理器：`com.1password.*`、`com.bitwarden.*`、`com.agilebits.*`、`com.apple.Passwords`、`com.apple.keychainaccess`
  - 系统安全设置：`com.apple.systempreferences`、`com.apple.SystemSettings`
  - 银行/证券客户端（用户可按 Bundle ID 追加）
- **三段式全局急停（`POST /v1/ops/emergency-stop`）**。快捷键 `CommandOrControl+Shift+.` 与 `/stop` 共用服务端控制。先在 0.5 秒内关闭新派发和工具入口，持久化全局暂停，再停止 Pi 和相关工具执行端并确认静止。macOS 独立模式需要观察 `CuaDriver.app` daemon 与最后一次实际桌面动作，Playwright 也检查实际浏览器执行端。最后释放对应锁和槽位，并通知用户。未确认静止时继续保留锁并显示停止中或停止失败。
- **跨重启恢复**。保留尚未启动的队列。服务重启时先恢复全局暂停状态，再初始化派发，队列继续暂停。执行端确认静止后，只有用户在桌面点击「恢复队列」才重新允许派发。当时正在执行的事项显示为中断，是否重试由用户逐件确认。若外部动作结果未知，先核对结果，再决定是否重试。

Pi 和受管浏览器候选使用上述同一门控。SQLite 记录急停阶段、受影响的 Run 和已知进程组。若快照先于 Worker 的进程信息写入，恢复时可从同一 Run 补齐 PGID。发现旧 CuaDriver 仍活动时，启动阶段保持队列暂停。桌面复核通过原租约核验私有 socket、manifest 和原进程组，要求该 daemon 退出。任何执行端身份缺失或无法确认退出时继续暂停。桌面恢复借助独立的本机凭据，同时检查维护状态。HTTP Bearer 可触发停止和查看状态，本机桌面命令用于恢复。详见 [AO-10](tasks/ao-10-v3-emergency-stop.md)。

单事项停止在确认原 Pi 进程组退出后才结算取消和归还槽位。Worker 已启动而后续运行记录写入失败时也执行同一退出检查。未确认时撤销旧 Run 的工具凭据并保留执行记录，用户可重试停止。若 V3 服务重启时发现已记录的旧组仍活动，暂停派发，待桌面复核并恢复队列。

macOS 默认的 MCP 进程将请求代理给独立的桌面执行端。见 [Cua Driver 进程模型](https://cua.ai/docs/cua-driver/concepts/how-cua-driver-works#processes-and-sessions)。

## 7. 模块 5：主用桌面端、首页/详情页 UI 收口与 Telegram 闭环

### 7.1 首页 5 项 UI 收口
1. **同 Run 告警卡原地合并更新**：Watchdog 疑似卡死提醒与超时告警在对话流中只保留 1 张最新状态卡（原地更新），禁止连续追加多张重叠历史告警卡。
2. **收口重复的“待处理”入口**：保留顶栏「N 项待你拍板 · M 进行中」胶囊与左侧「收件箱」，移除输入框上方横向滚动的冗余红色 `需介入` 药丸条；输入框上方仅在已选中某任务准备插话时显示 1 条极简上下文条（如 `正在向「任务名」实时插话 (Steer) [切排队] ×`）。
3. **左侧导航极简化**：彻底移除「书桌」，仅保留 `对话 / 收件箱 / 任务` + 底栏 `记忆与项目 / 设置`；清理 `对话` 标题下方孤立的绿色竖线伪影。
4. **输入框左下角改造**：移除旧 `dsh` 执行器切换，只保留**权限预设**、**插话模式切换（默认 `Enter` = `Steer` / `Cmd+Shift+Enter` = `Append`）**，并在 CUA 占用时显示醒目急停状态；补齐多行自适应、乐观上屏与中文 IME `isComposing` 防误触。
5. **内联审批卡**：L1/L2 审批卡直接内联渲染在对话流，清晰展示工具名、目标路径/URL、`tainted` 来源与「批准 / 附 1 行理由拒绝 / 直接中止」。

后台事项交付时，主对话只显示一条交付回执，包含事项名、结果短摘要和详情入口。完整结论与产物集中在事项详情。新回执保留用户正在阅读的位置和输入焦点。

### 7.2 任务详情页（单事聚焦态）首屏「4 问」闭环
当用户从任务列表、收件箱、系统通知或历史记录重新打开一件事时，任务详情页首屏（不依赖翻滚长工具日志）必须直接给出 4 个确定答案：
1. **做到哪了**。用 `Task.activeRunId` 和权威时间线确定当前状态、轮次和进度。对应 Run 的持久摘要提供要点，`progress.md` 补充说明。累计耗时和费用从账本读取。
2. **为什么卡住**：任务处于 `waiting_approval`、`waiting_continue`、`clarifying` 或 `failed` 时，首屏置顶原因横幅，直出阻塞原因、触发工具/目标与 `tainted` 来源；
3. **需要我决定什么**：把当前唯一待办决策区（审批卡「批准 / 附理由拒绝 / 中止」、澄清回复输入框、预算续跑选项、或失败重试按钮）置顶或锚定在首屏可见区，不埋在折叠日志底部；
4. **结果在哪里**。在专属结果区集中展示带来源轮次的结论与产出物，支持一键打开或定位。旧交付可查，当前决策始终由当前 Run 决定。过程工具流默认折叠。

### 7.3 Electron 桌面端增强与产品化打包（`desktop/src/main.ts`）
- **锁版本内置运行时与分发策略**：
  - macOS 安装端由 `stage-server.mjs` 暂存 Pi 1.7.0、依赖与许可证到 `resources/runtime/pi/`。启动前验证包内 CLI、Pi 版本和 Node 最低版本。Electron 45.6.1 已内置 Node 24，本地服务和 Pi 共享该可执行文件。Pegas 的每轮扩展随服务端代码分发，在执行时从现有适配器生成。桌面正式入口自动使用包内 Pi RPC。
  - Playwright 浏览器按需托管至 `~/.pegas/runtime/playwright/`，首次使用时自动拉取或复用；
  - `cua-driver` 采用独立安装检测与一键引导（不强绑进初始 DMG 体积），Setup Doctor 负责校验二进制存在与版本。
- **能力体检与一键授权引导（Setup Doctor，修复 TCC 授权主体）**：
  - 默认优雅降级：未装 `cua-driver` 或未授权时不阻塞聊天、开发与浏览器功能；
  - 开启「桌面操控（CUA）」或首次触发 CUA 时，通过执行 **`cua-driver permissions status`**（而非 Electron 的 `systemPreferences`，因为独立模式下 macOS 辅助功能与屏幕录制 TCC 权限归属 `CuaDriver.app` daemon 而非 `Pegas.app`）实时获取真实授权状态；缺失时展示红/绿状态灯并调用 `cua-driver permissions grant` 引导授权，授权后自动刷新就绪。（若未来切换为 `cua-driver mcp --direct` / `EmbeddedCuaDriverHost` 嵌入模式，再改为检测 `Pegas.app` 自身权限。）
- **核心交互增强**：
  - 全局急停快捷键 `CommandOrControl+Shift+.`；
  - 后台收到 `approval_request` 发 macOS 原生通知。用户点击后打开事项当前首屏。若审批仍待处理，显示对应决策卡。若已处理，显示当前状态和原审批结果，原卡保留为只读历史。通知到达时保留当前窗口焦点。
  - 托盘在菜单栏优先提示桌面操控占用、待审批或运行中。菜单同时显示三项状态，提供「打开 Pegas 浏览器手动登录」一键入口。主进程在关窗后继续从后端读取状态，远端状态注明归属，无法确认时显示状态未知。
  - 现阶段先打磨 macOS 闭环，暂不投入 Windows 安装包、签名与公证。

### 7.4 Telegram 移动端审批与消息闭环
- **Inline Keyboard 审批按钮**。文件与 Skill 的审批通知显示「查看修改 / 中止」。用户打开完整且符合隐私策略的预览后，可选择「批准 / 中止」。回调数据是固定动作，审批身份保存在已送达消息的持久绑定中。审批通知和预览均关闭链接预览。[Telegram Bot API](https://core.telegram.org/bots/api#inlinekeyboardbutton)
- **回调处理与跨端幂等**。只接受配置所有者对自己私聊中绑定消息的操作。核对当前挂起 Run 和审批摘要后，Telegram 与桌面复用同一个事务。通过 `answerCallbackQuery` 返回权威结果，并根据 SQLite 状态清除两处旧按钮。更换连接设置时，等待上一个实例提交已确认的投递记录并退出，再启用新实例。
- 手机发送链接、文本或图片，沿用三选一路由。无说明的图片默认请求查看内容。需要确认归属时保留原附件，确认后读取。私聊图片使用同 Bot API 连接和代理下载，以账号和原消息绑定封存收据，重试复用原附件。图片事项的 Telegram 通知和交付摘要只投递到绑定账号。见 [GW-05](tasks/gw-05-v3-image-attachments.md)。

## 8. 分阶段实施计划与验收标准

### Phase 0 · Pi RPC 验证

用临时数据验证锁定版本和首批模型配置，覆盖 §4.1 的协议行为。把结果和限制写进验收清单。此阶段保留 V2 执行链路。

### Phase 1 · 可日用的桌面开发闭环

让一个真实开发事项从桌面发起，在隔离工作区执行，能插话、审批、拒绝后调整、澄清和交付。接入 Router、Pi RPC、Local Bridge、审批事务和 §6.1 的受控工具边界。复用 V5 权威时间线，在这一阶段完成 AC-5.2，实测离开后重开能看懂当前决定和结果。另验收并行事项在另一事项等待时仍能运行。

首个开发事项在新建的隔离工作区运行项目约定的检查，在事项详情交付可打开的本地 Diff 和检查结果。用户重开事项后可以审阅 Diff，并自行标记验收。检查失败时保留可审阅的改动，并明确显示失败项。提交、推送和 PR 由用户另行发起。

### Phase 2 · 物理减法与干净建库

在 Phase 1 通过后执行模块 0 删除清单，切换默认执行器和 schema，更新 smoke 的 schema 检查，再执行 AC-0.1 / AC-0.2。持续运行 `pnpm check`、`pnpm smoke`、`pnpm ratchets:check`，保留核心行为的等价回归证据。

### Phase 3 · 外部能力、急停和跨端审批

落地外部 MCP、服务端污点、资源锁、桌面实际执行端的急停、Setup Doctor 与 Telegram 所有者审批。用实机验收桌面和手机互通、按键后停止派发、外部内容门控及常驻提醒。完成剩余首页交互与分发验证。

一次提醒沿用已有审批和调度。首屏供用户核对原文、确切时间及渠道。批准后由服务端在当前续跑写入计划。到期原文进入收件箱，Telegram 私聊只能接收提案时已绑定且仍配置的账户。见 [常驻提醒](tasks/ao-01-v3-durable-reminder.md)。

### Phase 4 · 主力开发与自举

连续一周用 V3 完成主力开发、个人事务及 Pegas 自身迭代。记录真实场景的阻塞和验收证据。自举升级沿用候选构建与独立切换边界。
