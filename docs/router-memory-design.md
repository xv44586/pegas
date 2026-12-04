# Pegas v2：Router、Memory、异构 Worker / MCP Hub 与 LLM 周边详细架构设计

> 本文保留 Router 与 Memory 的设计演进。2.8.0 使用现有 Router 与 SQLite 契约，模型提议经候选服务入库，确认时重新检查内容与索引词。当前边界与缺口见[总体架构](architecture.md)与 [Feature Map](feature-map.md)。


> 适用范围：直接对接 `pegas_v2_architecture.md`（Baseline Spec）  
> 核心约束遵守：单进程模块化、11 张核心表不膨胀、**不做向量数据库**、**不做后台静默记忆蒸馏**、单文件 ≤ 500 行、前后端共享 `packages/contracts` Zod 契约、核心层零执行器（`dsh`/`pi`/`claude`/`codex`）泄漏。  
> 吸收参考：结合 [DeepSeek Super-agent](https://cellcog.ai/blog/deepseek-super-agent/)、[Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams)、Hermes Agent、[@meow2149 Harness Memory Subsystem](https://x.com/meow2149/status/2126748351265968611) 以及 [yetone/magpie](https://github.com/yetone/magpie)（MCP Router、网关路由、Context 透视、Token 记账与出站脱敏）的一线工程与避坑经验。

## 1\. 设计目标：解决 v2 规格中的六个落地卡点

在 `pegas_v2_architecture.md` 的基线框架下，个人 Agent 从原型走向长期可用最容易卡在六个具体问题：

1. **Router 隐式归属与上下文膨胀**：日常大量消息是对**已有 Task 的追问、纠偏或澄清答复**；尤其在 Telegram 这类永不结束的单会话通道里，若不设截断边界，Token 与误判率都会迅速失控。  
2. **显式记忆全量注入必然爆炸且易漂移**：如果人写规则与系统提炼记忆混写同一个 `memory.md` 并整文件注入，既会因为并发写产生竞态，也会在几周内突破 L1/L2 预算，并因旧结论残留、召回反馈环或外部输入污染导致语义漂移。  
3. **无向量库下的中文召回与 Worker 读写边界**：原规格明确禁止向量库与静默蒸馏，但 `memories_fts` 默认 `unicode61` 分词对中文无空格检索效果很差；同时 Worker 执行中需要按需查历史记忆与历史对话原文，却不能并发直写全局记忆。  
4. **单核并发与复杂协作的取舍**：90% 的个人事务需要 DeepSeek 式单 Router \+ 隔离多 Worker 控成本降噪音，但 10% 的高难度任务（架构评审、多假设排障）需要多视角点对点博弈（Agent Team）甚至跨模型异构协作（Codex \+ Claude Code），同时又不能破坏 11 张表与单进程边界。  
5. **异构工具格式与 MCP 上下文爆炸**：接入多个 MCP Server 动辄塞入数万 Token 工具定义（5 个常见 MCP 约 58 个工具 / 55,000 Tokens），不同 Agent Core 的工具配置格式与延迟加载支持度各不相同，直接全量挂载会打爆上下文或打碎 KV-Cache。  
6. **大模型周边可观测性与成本黑盒**：缺乏多模型按角色路由/降级、无法看清“到底是什么撑爆了上下文窗口”、缓存读写与长上下文阶梯定价算不准，以及 `.env`/日志中的密钥明文随 Prompt 出站泄漏。

本设计用五组机制一次解决：**两级轻量 Router**、**物理读写隔离的 Index \+ Detail 两层 Memory**、**异构 Worker 适配与按需 `TeamWorker` 黑盒**、**基于 `registry.yaml` 与渐进式 MCP Hub 的统一能力装配层**，以及 **轻量可控的大模型接入、Context 透视、Token 账本与规则脱敏层**。

## 2\. Router 详细设计

### 2.1 四路决策模型（补齐既有 Task 续接）

在原 3 路分流基础上，将 Router 的结构化输出明确为 4 种互斥动作，覆盖所有 Web 与 Telegram 入站消息：

| 决策动作 (`action`) | 触发场景 | 系统执行动作 |
| :---- | :---- | :---- |
| `direct_reply` | 纯概念问答、临时计算、无需落盘或工具的轻量对话 | 直接写 `assistant_reply`（`taskId = null`），不建 Task |
| `create_task` | 新委托（明确目标 → `queued`；模糊想法 → `clarifying`） | 创建 `Task`，自动绑定 `projectId`、`WorkspaceMode`、粗粒度 `workerProfile` 与 `executionMode`（`standard` / `team`） |
| `continue_task` | 回答澄清问题、对运行中任务纠偏、审批回复、或在已完成任务上追问/接力 | 命中目标 `taskId`：按当前状态分别触发澄清转 `queued`、`handle.steer()`、审批处理或派生新 Run / 接力新 Task |
| `manage_meta` | 明确要求改绑 Project、中止某任务、查看进行中清单、或管理记忆 | 调用对应领域 Service（`reassignProject` / `cancelTask` / 状态汇总），写事件回执 |

### 2.2 两级路由流水线（确定性前置 \+ 定长 LLM Router）

为了省 Token 并杜绝低级误路由，入站消息先过 **Stage 0（0 Token 规则层）**，未命中才进入 **Stage 1（LLM Router）**：

1. **Stage 0：确定性前置路由（0 ms / 0 Token）**  
     
   - **显式指令拦截**：`/tasks`、`/cancel <id>`、`/team <goal>`（显式指定 `executionMode = 'team'`）、Web 端审批按钮或 Task 详情页内发送的消息（前端直接携带 `explicitTaskId`），跳过 LLM Router，直达 `TaskService`。  
   - **Telegram Reply 精确映射**：若入站消息带 `reply_to_message_id`，查 `timeline_events(source_channel, external_message_id)` 命中 `taskId`，直接走 `continue_task`（对应 DeepSeek Super-agent 的线程订阅直连，减少 \~30% Router 决策）。  
   - **单澄清快速提示**：若当前全库仅存在 1 个 `clarifying` 状态且最近 10 分钟内发问的 Task，将它标记为高优先级候选上下文传给 Stage 1（仍由 Stage 1 确认用户是在回答澄清，而非突然开启全新话题）。

   

2. **Stage 1：结构化 LLM Router（严格定长输入预算 ≤ 4,000 tokens）** Router 永远不配执行工具、不读 Worker 的工具执行日志、也不拆解单个任务的内部步骤。每次推理**严格按变更频率从低到高拼接槽位**，最大化前缀 KV-Cache 命中率：

| 拼接顺序与槽位 | 数据来源 | 硬预算上限 | 组装规则与缓存优化 |
| :---- | :---- | :---- | :---- |
| **1\. System Prompt** | 静态路由规则 \+ 输出 Schema \+ 岗位 Profile 与 Skill 一句话索引 | \~800 tokens | **前缀完全固定**（不放具体工具 Schema，不放精确到秒的时间戳） |
| **2\. 手写硬规则（L1 Manual）** | `~/.pegas/memory/manual.md`（人写、系统只读） | ≤ 600 tokens | 优先级最高，变更极低频；超长自动截断并在前端/简报提示 |
| **3\. 置顶热索引（L1 Pinned）** | `~/.pegas/memory/pinned.md`（SQLite 单向生成） | ≤ 500 tokens | 头部带容量水位（如 `[60% — 9/15 entries]`），仅在人工确认时变动 |
| **4\. 活跃 Project 清单** | `projects` 表（`archived_at IS NULL`） | ≤ 400 tokens | 每条只含 `id / name / workspacePath / 一句话 description` |
| **5\. Active Tasks 表** | `tasks` 表（进行中/澄清中/待审批 \+ 最近 5 条已完成） | ≤ 800 tokens | 每条只含 `id / projectId / status / title / 一句话最新进展` |
| **6\. 近期主时间流** | `timeline_events` 最近 8–10 条用户/助手消息 | ≤ 600 tokens | 单条截断至 200 字，为 Telegram 等持续通道提供硬会话边界 |
| **7\. 当前入站消息** | 本次用户输入 \+ 通道元信息 \+ 当前日期（精确到分钟） | ≤ 300 tokens | 放在消息最末尾，避免破坏前置缓存 |

### 2.3 Router 契约定义（`packages/contracts/src/router.ts`）

使用 Zod 判别联合类型作为唯一契约，服务端用 `safeParse` 校验，解析失败自动重试一次并降级为安全反问，绝不裸写 `as RouterDecision`：

```ts
import { z } from 'zod';

const WorkspaceHintSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('git_worktree'), baseBranch: z.string().optional() }),
  z.object({ kind: z.literal('directory'), targetPath: z.string().optional() }),
  z.object({ kind: z.literal('none') }),
]);

export const WorkerProfileIdSchema = z.enum(['coding', 'research', 'life_ops', 'general']);
export const ExecutionModeSchema = z.enum(['standard', 'team']);
export const AgentCoreIdSchema = z.enum(['auto', 'claude_code', 'codex', 'builtin_loop']);

export const RouterDecisionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('direct_reply'),
    reply: z.string().min(1),
    confidence: z.number().min(0).max(1),
  }),
  z.object({
    action: z.literal('create_task'),
    needsClarification: z.boolean(),
    clarificationQuestions: z.array(z.string()).max(2).default([]),
    projectId: z.string().nullable(),
    title: z.string().max(80),
    clarifiedGoal: z.string().nullable(),
    workspaceHint: WorkspaceHintSchema,
    workerProfile: WorkerProfileIdSchema.default('general'),
    executionMode: ExecutionModeSchema.default('standard'),
    preferredCore: AgentCoreIdSchema.default('auto'),
    suggestedSkills: z.array(z.string()).max(3).default([]),
    upstreamTaskIds: z.array(z.string()).default([]),
    confidence: z.number().min(0).max(1),
  }),
  z.object({
    action: z.literal('continue_task'),
    taskId: z.string(),
    subAction: z.enum([
      'answer_clarification', // 回答 clarifying 问题
      'steer_running',        // 对 running 任务做轻量纠偏
      'supersede_and_rerun',  // 目标/目录大改，中止旧 Run 重跑
      'follow_up_completed',  // 对 completed 任务派生新 Run
    ]),
    instruction: z.string().min(1),
    confidence: z.number().min(0).max(1),
  }),
  z.object({
    action: z.literal('manage_meta'),
    operation: z.enum(['reassign_project', 'cancel_task', 'list_active_tasks']),
    taskId: z.string().nullable(),
    targetProjectId: z.string().nullable(),
    reply: z.string().min(1),
    confidence: z.number().min(0).max(1),
  }),
]);

export type RouterDecision = z.infer<typeof RouterDecisionSchema>;
```

### 2.4 低置信度护栏与并发安全

- **保守确认阈值**：当 `continue_task` 或带物理目录绑定的 `create_task` 返回 `confidence < 0.72` 时，服务端拦截自动执行，改为直接回复一句短确认，避免派错目录或误伤正在运行的 `worktree`。  
- **单消息队列串行化**：Router 针对同一用户会话按 FIFO 串行消费入站消息；若 Router 推理期间用户连发两条消息，第二条自动排队或合批处理，彻底避免并发创建重复 Task。  
- **用量闭环**：每次 Stage 1 调用结束，立即写入 `usage_records(source = 'router', task_id = resolvedTaskId)`，方便在用量页对比 Router 与 Executor 的真实成本占比。

## 3\. Memory 详细设计（物理读写隔离 \+ Index / Detail 两层防爆炸）

在严格遵守 **“不做向量数据库、不做后台静默记忆蒸馏”** 的前提下，采用 **「手写只读 \+ 库生只读 \+ SQLite FTS5 按需冷查」** 的三段式布局。

### 3.1 物理读写隔离与两层职责划分（彻底消灭竞态）

彻底放弃“人机共写同一个 `memory.md`”的双向同步思路，将文件按所有权一拆为二（明确**层级只决定加载方式，不代表信息可信度**）：

| 层级与文件 | 写入所有权 | 定位与优先级 | 硬预算与保护 | 谁会读取 |
| :---- | :---- | :---- | :---- | :---- |
| **Index-A：手写硬规则** `~/.pegas/memory/manual.md` `~/.pegas/projects/<id>/manual.md` | **人写、系统只读** | 存你的硬偏好、目录约定、工作流铁律；**冲突时优先级最高**，Pegas 绝不改写 | 用户级 ≤ 600 tokens；项目级 ≤ 800 tokens；超长截断并在前端/简报轻提示 | Router（读用户级）、Worker 启动装配（读用户级 \+ 项目级） |
| **Index-B：置顶热索引** `~/.pegas/memory/pinned.md` `~/.pegas/projects/<id>/pinned.md` | **SQLite 单向生成、人只读** | 仅渲染 SQLite 中 `status='active' AND tier='pinned'` 的原子条目，头部自动附带容量水位（如 `[65% — 13/20 entries]`）与来源标识 | 用户级 ≤ 15 条 / ≤ 500 tokens；项目级 ≤ 20 条 / ≤ 1,000 tokens | Router（读用户级）、Worker 启动装配（读用户级 \+ 项目级） |
| **Detail：完整事实与历史原文** `pegas.sqlite`（`memories` \+ `memories_fts` \+ `timeline_events_fts`） | **单主进程事务写** | 唯一真相源（SSOT）。保存全部 `archive` 事实、`superseded` 历史链、`deleted` 墓碑指纹及原始对话流，**永不整表注入** | 无硬条数上限（个人 5 年数万条以内） | Worker 执行中通过内置只读 Memory MCP 按需拉取 |

**彻底消灭 `pinned.md` 写入竞态的三条铁律**：

1. **Task 结案不碰 `pinned.md`**：Worker 结束只在 SQLite 写 `status = 'candidate'`，不触发文件写入；只有用户点确认置顶、删除或简报确认整理时才更新文件。  
2. **串行防抖 \+ 确定性全量重渲染 \+ 原子 `rename`**：按 `projectId` 走内存单线程防抖队列；每次从 SQLite 读取最新全部 `active + pinned` 行（按 `category, created_at, id` 固定排序）→ 纯函数渲染完整 Markdown（带 `AUTO-GENERATED` 头与容量水位）→ 写 `.tmp` → `fs.rename` 原子替换。  
3. **单次 Run 冻结快照（Frozen Snapshot）**：Worker 启动时一次性读入 `manual.md` 与 `pinned.md` 并冻结进 `AssembledContext`，运行中途绝不改写 System Prompt 前缀，兼顾前缀 KV-Cache 命中率与过程可复现；若运行期间发生用户显式删除/撤回记忆，下次调用前失效缓存并重建快照。

### 3.2 对现有 `memories` 表的最小增量升级（不新增核心业务表）

保持 v2 原有的 **11 张核心表** 不变，在 `memories` 表补全来源分级、同源追踪与墓碑字段，并将 FTS5 升级为原生支持中文的 `trigram`：

```sql
CREATE TABLE memories (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,                        -- 'user' | 'project'
  project_id TEXT REFERENCES projects(id),
  tier TEXT NOT NULL DEFAULT 'archive',       -- 'pinned' (进 pinned.md) | 'archive' (仅 Detail 按需查)
  category TEXT NOT NULL DEFAULT 'fact',      -- 'preference' | 'decision' | 'fact' | 'pitfall' | 'rejected'
  source_type TEXT NOT NULL DEFAULT 'model_inferred', -- 'user_explicit' | 'external_obs' | 'model_inferred'
  content TEXT NOT NULL,                      -- status='deleted' 时清空为 '[DELETED]'
  content_hash TEXT NOT NULL,                 -- 归一化内容指纹，用于幂等去重与 Tombstone 防复活校验
  keywords TEXT NOT NULL DEFAULT '',          -- 空格分隔的中英文短词/别名，辅助 2 字中文精确命中
  source_task_id TEXT REFERENCES tasks(id),
  source_event_ids TEXT NOT NULL DEFAULT '[]',-- JSON 数组：原始证据事件/Run ID，用于同源追踪与防召回回环
  superseded_by TEXT REFERENCES memories(id), -- 指向替代它的新记忆 ID，形成可审计的时序更新链
  status TEXT NOT NULL,                       -- 'candidate' | 'active' | 'superseded' | 'deleted'
  last_recalled_at TEXT,                      -- 最近被 Worker 召回的时间，供定期冷热降级参考
  deleted_at TEXT,                            -- Tombstone 删除时间戳（非空即阻断读取与重提）
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_memories_scope_tier_status ON memories(scope, project_id, tier, status);
CREATE INDEX idx_memories_source_task ON memories(source_task_id);
CREATE INDEX idx_memories_content_hash ON memories(scope, project_id, content_hash);

CREATE VIRTUAL TABLE memories_fts USING fts5(
  memory_id UNINDEXED,
  scope UNINDEXED,
  project_id UNINDEXED,
  content,
  keywords,
  tokenize = 'trigram'
);

CREATE VIRTUAL TABLE timeline_events_fts USING fts5(
  event_id UNINDEXED,
  task_id UNINDEXED,
  content,
  tokenize = 'trigram'
);
```

### 3.3 防语义漂移与防污染的六条准入红线

1. **只存“代码里看不出来的东西”，拒绝流水账**：严禁写入瞬时任务进度、易变代码细节和原始抓回日志；鼓励写入用户纠偏、`category = 'rejected'`（否决原因）、环境坑和稳定个人偏好。  
2. **来源分级与可信度/指令权限分离**：`external_obs` 与未经确认的 `model_inferred` 永远不能直接升格为 `preference` 或指令级规则，阻断外部网页内容经由记忆链演变为持久化 Prompt Injection。  
3. **同源证据追踪（防 Recall Feedback Loop）**：提炼 `candidate` 时排除启动时注入的 `manual.md` / `pinned.md` 文本并记录 `source_event_ids`，避免旧记忆被反复召回后误判为新独立证据。  
4. **原子条目清单代替滚动散文摘要**：刷新顶部现状综述时必须基于当前全部有效原子条目从头重算，绝不对旧摘要做二次摘要。  
5. **入库前轻量安全扫描**：确定性规则拦截隐形 Unicode 控制字符、疑似越权指令注入以及 API Key / Token / 私钥片段。  
6. **冲突强制表决（`superseded_by`）**：提炼 `candidate` 时同步检查当前 `pinned` 冲突，交付卡直接提供“用新记忆替换旧记忆 `#M12`”的一键选项。

### 3.4 显式生命周期与 Tombstone 防复活闭环

1. **产生（`candidate`）**：Task 结案时调用轻量模型产出 0–3 条带 `source_type` 与 `source_event_ids` 的 `candidate`，过安全扫描与 Tombstone 校验后附在 `delivery_card` 底部供人工确认。  
2. **定期整理（简报显式确认）**：超上限或 7 天新增 ≥ 8 条时在 `BriefingPage` 生成整理建议卡，仅在人工确认后单事务提交并重渲染 `pinned.md`。  
3. **Tombstone 墓碑删除与同事务二次校验**：删除时同步写 `status = 'deleted'`、`content = '[DELETED]'`、`deleted_at` 并删 FTS5 索引、立刻重渲染 `pinned.md`；任何异步 `candidate` 写入前必须在同一事务内校验 `content_hash` / `source_event_ids` 未命中 Tombstone，防止旧后台任务将已删记忆复活。

## 4\. Worker 与 Memory 的协作契约（Push \+ Pull \+ Propose）

1. **启动前（Push 冻结最小装配）**：`ContextAssembler` 拼接 L1（用户 `manual.md + pinned.md` ≤ 1,100t）、L2（项目 `manual.md + pinned.md` \+ `nativeInstructionHints` 路径指针）、L3（`clarifiedGoal + upstreamDeliveries`），写入 `context-snapshot.json` 供 Context Inspector 审计。  
2. **执行中（Pull 只读按需召回）**：将 `memory_search`、`memory_read`、`session_search`、`searchTasks` 封装为 Pegas 内置本地只读 **Memory MCP Server**。所有检索前置过滤 `status = 'active'` 与 Scope；单次 Run 硬限制最多 6 次召回、单次返回 ≤ 1,000 tokens，所有异构 Worker 与 `TeamWorker` 成员共用同一只读通道，绝不并发直写 SQLite。  
3. **执行后（Propose & Commit）**：Worker 无记忆写权限；中间草稿与产物留在当前 Run 的 `worktreePath` 或 `~/.pegas/artifacts/<task-id>/<run-id>/`，结案只回传 `summary` 与 `artifacts`，由主进程统一触发 `candidate` 提炼流。

## 5\. 异构 Worker 适配与按需 Agent Team（`TeamWorker`）设计

采用 **「Router-Worker 做常驻主干 \+ 按需挂载异构 `TeamWorker`」** 的混合架构，兼顾 90% 日常任务的低成本并发与 10% 复杂任务的对抗式质量把关。

### 5.1 决策权四层边界（谁决定用 Sub-agent 还是 Agent Team）

| 架构组件 | 负责决定什么 | 不应该管什么 |
| :---- | :---- | :---- |
| **Router（总调度）** | **粗粒度分诊**：识别显式指令（`/team`、“多角度评审”）或预设高价值白名单，决定 `executionMode`（`standard` / `team`）、`workerProfile` 与 `preferredCore` | 不决定内部要不要用 Sub-agent；不扮演 Team Lead；不参与成员讨论 |
| **StandardWorker（常规执行）** | **执行期自治**：自由调用轻量 Sub-agent（并行检索、读大文件、跑测试）；连续卡死或发现多冲突假设时抛出 `escalate_to_team` 升级申请 | 不在未经确认的情况下私自拉起高成本 Agent Team |
| **TeamWorker（团队黑盒）** | **对内当 Team Lead**：按任务拉起 3–5 个同构或异构 Teammates，维护共享 Task List 与 Mailbox，收敛共识后**对外只交一份 `Run.summary`** | 不直接把内部讨论刷屏给用户；不新增全局数据库表 |
| **Watchdog（巡检熔断）** | 定时巡检所有活跃 Run 进度；对 `TeamWorker` 额外执行**最大人数（≤5）、最大互审轮次（≤3）、Token 硬上限**三重熔断 | 不干预具体业务逻辑 |

### 5.2 异构 Agent Core 适配与 `TeamWorker` 落地（守住 11 张表与单文件 ≤ 500 行）

- **统一 `WorkerAdapter` 接口**：在 `server/src/workers/adapters/` 下为每个执行内核维护一个独立小文件（每个 \< 200 行）：`claude-code.ts`、`codex.ts`、`builtin-loop.ts`。Router 与 `TaskService` 永远只面对 `WorkerAdapter`，核心层零执行器泄漏。  
- **单次 Run 黑盒承载 `TeamWorker`（零新表）**：  
  - `TeamWorker` 对外仍是一次标准 `Run`（复用 `tasks / runs / run_audit_entries`）。  
  - 启动时在 `~/.pegas/artifacts/<task-id>/<run-id>/team/` 下生成临时目录，存放 `tasks.json`（带依赖解锁与文件锁）与 `inboxes/<member>.json`；涉及写代码时为写手成员分配独立 Git Worktree，防止并行改崩同一文件。  
  - **跨 Core 协作总线（Team Bus MCP）**：Pegas 主进程在 `TeamWorker` 运行期暴露一个极简本地 Streamable HTTP MCP 端点 `/mcp/team/<runId>`，仅提供 4 个工具：`team_list_tasks`、`team_claim_task`、`team_send_message`、`team_read_inbox`。将其同时挂载给 Codex（如写实现）与 Claude Code（如做安全/架构 Review），无需修改各家 CLI 源码即可实现异构 Agent Team 点对点互审。  
- **升级逃生舱复用现有审批卡**：当 `StandardWorker` 触发 `escalate_to_team(reason, hypotheses)` 时，主进程直接往时间流写一条审批事件（复用 Web 交付卡 / Telegram 回复确认），用户回复“准”后再派生 `executionMode = 'team'` 的新 Run，彻底守住个人 API 预算。

## 6\. 统一能力注册表与 MCP 渐进式加载（吸收 `yetone/magpie` 实战经验）

### 6.1 三层能力供给与 `registry.yaml` 统一配置

能力资产遵循 **「核心内置（5–8 个） \+ 外部按需安装（对话式引导） \+ 个人 `SKILL.md` 自生长」** 三层供给，统一收口在 `~/.pegas/registry.yaml`，避免为不同 Agent Core 重复维护工具定义：

- **工具统一收口为 MCP Server / CLI**；**Skill 统一收口为纯文本 `SKILL.md` \+ `scripts/`**。  
- **三层可见性装配**：  
  1. **Base 层**：所有 Worker 默认只给基础只读工具与内置 Memory MCP（`memory_search` / `memory_read` / `session_search` / `searchTasks`）。  
  2. **Role Profile 层**：按 `coding` / `research` / `life_ops` / `general` 四个 Profile 声明允许挂载的 MCP 白名单，外部高危写工具默认挂审批门禁或 Observe Mode。  
  3. **Skill 渐进加载层**：启动时只注入“Skill 名称 \+ 一句话描述”索引（或由 Router 预选 1–2 个），Worker 确认需要时再读取完整 `SKILL.md`。

```
# ~/.pegas/registry.yaml 示例（由 Zod RegistrySchema 校验）
version: 1
mcpServers:
  pegas_memory:
    builtin: true
    transport: http
    url: http://127.0.0.1:3426/mcp/memory
    mode: shared
    alwaysEager: true          # 核心高频工具永不折叠
    idleTimeoutSec: -1         # 常驻不回收
  github:
    transport: stdio
    command: npx
    args: ["-y", "@modelcontextprotocol/server-github"]
    mode: shared               # 走 Pegas MCP Hub 共享进程池
    idleTimeoutSec: 600        # 空闲 10 分钟回收
    writeRequiresApproval: true
  chrome_devtools:
    transport: stdio
    command: npx
    args: ["-y", "chrome-devtools-mcp", "--autoConnect"]
    mode: shared
    idleTimeoutSec: -1         # 有状态授权服务禁用空闲回收，防反复弹窗
  local_fs:
    transport: stdio
    command: npx
    args: ["-y", "@modelcontextprotocol/server-filesystem"]
    mode: direct               # cwd 敏感型服务绕过共享 Hub，由 Worker 在任务目录直连启动

profiles:
  coding:
    mcp: [pegas_memory, github, local_fs]
    defaultCore: claude_code
  research:
    mcp: [pegas_memory, chrome_devtools]
    defaultCore: builtin_loop
  life_ops:
    mcp: [pegas_memory]
    defaultCore: builtin_loop
```

### 6.2 Pegas 本地 MCP Hub 渐进式加载架构（对标 `yetone/magpie`）

业界已验证，仅挂载 5 个常用 MCP 就会在对话开始前消耗约 **55,000 Tokens**。参考 [yetone/magpie MCP Router](https://github.com/yetone/magpie/blob/main/docs/subsystems/mcp-router.md) 与 Anthropic/OpenAI 的延迟发现机制，Pegas v2 在主进程内置轻量本地 **MCP Hub**（`/mcp/hub/:runId`），采用 **“能力卡片导览 \+ 双轨按需折叠 \+ 缓存友好静态顶层”** 设计：

| 机制 | 设计做法 | 解决的痛点与参考来源 |
| :---- | :---- | :---- |
| **1\. 高频直出 \+ 长尾折叠（`find_tools` \+ `call_tool`）** | `alwaysEager: true` 的核心内置工具（如 Memory 4 工具）直接暴露；当该 Profile 挂载的外部 MCP 工具总数 **\> 10 个** 且目标 Core 无原生搜索时，Hub 自动将其余工具折叠为 2 个静态顶层元工具：`find_tools(query)` 与 `call_tool(name, arguments)` | 搜索到的 Schema 通过普通 `tool_result` 返回，**顶层 `tools[]` 数组全程不变**，100% 保住前缀 KV-Cache（避免 Claude Code `ToolSearch` 在非 Anthropic 路由上中途修改 `tools[]` 打碎缓存，见 [Magpie \#7349](https://github.com/yetone/magpie/issues/7349)） |
| **2\. 按 Core 能力声明防“双层套娃”** | 在 `WorkerAdapter` 显式声明 `supportsNativeToolSearch`（如 Claude Code、Codex）与 `supportsNativeCodeMode`（如 OpenCode 2.x）；若目标 Core 已启用原生延迟加载，Hub 透传完整 `<server>__<tool>` 列表而非再次折叠 | 彻底避开 [Magpie \#6200](https://github.com/yetone/magpie/issues/6200) 的“Code Mode 里套 `find_tools`”双层嵌套问题；同时跨厂商路由禁用原生 `defer_loading` 时可一键回退到 Hub 折叠 |
| **3\. 零 LLM 成本的能力目录卡片** | 在 MCP 握手 `initialize.instructions` 中由确定性代码自动拼装 ≤ 2,000 字符的摘要目录（列出每个 Server 名称、一句话用途与核心工具名，缓存于 `~/.pegas/mcp-hub-cards.json`） | 解决“工具藏在 `find_tools` 后模型根本不知道有这个能力、于是绕路硬干”的发现盲区（[Magpie `mcp-router.md`](https://github.com/yetone/magpie/blob/main/docs/subsystems/mcp-router.md)） |
| **4\. 懒启动 \+ 按服务粒度 `idleTimeoutSec`** | 共享池里的 stdio MCP 进程在首次调用时才冷启动；每个 Server 独立配置 `idleTimeoutSec`（默认 600s，`-1` 为保活，重内存浏览器可设 180–300s），回收进程后保留已缓存的 `tools/list` | 避开 [Magpie \#7531](https://github.com/yetone/magpie/issues/7531) 全局 10 分钟一刀切回收导致有状态浏览器/授权连接频繁断开的痛点 |
| **5\. `direct` 逃生舱 \+ 直连调用防雪崩** | `mode: direct` 的 `cwd` 敏感服务由 Worker 在各自 `worktree` 目录直连启动；Hub 内 `tools/call` 直接按 `<server>__<tool>` 前缀路由到目标 Server，**绝不触发全量上游重列举** | 避开 [Magpie \#4382](https://github.com/yetone/magpie/issues/4382) 的工作目录漂移，以及 [Magpie \#4606](https://github.com/yetone/magpie/issues/4606) 单个慢/卡死上游拖垮全局所有健康工具的雪崩问题 |
| **6\. 避免小模型深层嵌套 JSON 崩坏** | 仅对外部长尾工具使用 `call_tool({ name, arguments })`，高频写操作与核心内置工具保持扁平直出；网关层对畸形闭合括号做只读诊断与明确错误回灌（不静默吞错，也不自动重试有副作用的调用） | 避开 [Magpie \#7678](https://github.com/yetone/magpie/issues/7678) 中 `call_tool` 多层嵌套导致部分模型括号错配静默中断会话的问题 |

## 7\. 大模型接入、Context 透视、Token 账本与出站脱敏（吸收 `yetone/magpie` 周边设计）

对照 [yetone/magpie 完整参考文档](https://github.com/yetone/magpie/blob/main/docs/reference.md) 与其生产实践，Pegas v2 坚持 **“不重造全功能桌面网关、但把核心可观测与防坑能力内建到位”** 的原则：若本机已运行 `magpie`，可直接将 `http://127.0.0.1:3425` 配成 Pegas 的一个上游 Provider 复用多订阅池与四向协议翻译；同时 Pegas 自身补齐以下四块大模型周边能力。

### 7.1 轻量模型接入层与故障冷却（`ModelClient`）

- **配置与元数据分离（接入 `models.dev` 目录）**：在 `~/.pegas/models.yaml` 中按角色绑定模型槽位（`router`、`memory`、`worker_default`、`worker_fast`）与主备列表；模型的上下文窗口、最大输出、推理档位与官方参考单价从 `models.dev` 定期同步并缓存在本地 `~/.pegas/models-catalog.json`（离线可用），支持按 `provider/model` 覆盖自定义中转单价与窗口上限。  
- **缓存粘性 \+ 按错误类型精细冷却**：  
  - **5 分钟前缀缓存粘性（Cache Affinity）**：同一会话/Run 在上一轮命中缓存且间隔 ≤ 5 分钟时，优先留在原 Provider/Key 上，不盲目轮询打碎 KV-Cache。  
  - **分级冷却与错误保真**：429 限流优先信任上游 `Retry-After`（上限 1 小时，无头则 1m→30m 指数退避）、欠费冷却 30 分钟、5xx 退避 1m→10m、内容安全拒答不冷却账号；**严禁凭本地估算 Token 把普通 502 / TCP 超时改写成 `context_length_exceeded`**（避开 [Magpie \#5486](https://github.com/yetone/magpie/issues/5486) 的误判中断问题）。

### 7.2 Context Inspector 升级（看清“到底是什么撑爆了窗口”）

在现有 `context-snapshot.json`（零新表）基础上，对标 [Magpie Context 视图](https://github.com/yetone/magpie/issues/6022) 升级单轮上下文构成拆解，并在 Web 端展示堆叠占比条与逐段明文审计：

- **五段精确归因**：每轮快照记录 `systemPrompt`、`manualAndPinned`、`toolsAndMcp`、`taskAndHistory`、`toolResults` 五段 Token 占用，以及 `windowSize`、`compactThreshold`（默认 85% 预警）、`fillRatio` 和 `cacheHitRatio`。  
- **实测 vs 估算严格标注（防虚假爆炸）**：上游返回 usage 的轮次标为 `source: 'counted'`；中途取消（499）或流断连的轮次标为 `source: 'estimated'` 并灰显提示，绝不把本地估算值混当上游实测值（避开 [Magpie \#3169](https://github.com/yetone/magpie/issues/3169) 估算高出实测 1.5–1.6× 造成的误报）。  
- **解耦“展示窗口”与“压缩阈值”**：配置中显式区分模型的 `maxContextWindow` 与单次 Run 的 `compactAtTokens`（避开 [Magpie \#4154](https://github.com/yetone/magpie/issues/4154) 中客户端过早压缩或迟迟不触发压缩的冲突）。

### 7.3 精细化 Token 与成本账本（升级现有 `usage_records` 表，不增新表）

保留原有 11 张表不变，将 `usage_records` 补齐至生产级记账口径（参考 [Magpie Usage 计费规范](https://github.com/yetone/magpie/blob/main/docs/reference.md)）：

```sql
-- 在现有 usage_records 表中增量补全以下核心统计字段
-- source: 'router' | 'worker' | 'team_member' | 'memory'
-- asked_model / served_model: 记录请求模型与上游实际响应模型（捕获中转静默换模）
-- provider_key_fp: 上游 Key 指纹（绝不存明文 Key）
-- uncached_input_tokens, output_tokens, reasoning_tokens
-- cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens
-- cost_usd REAL NULL           -- NULL 表示未定价，严禁伪装成 0 元
-- ttft_ms INTEGER, duration_ms INTEGER
-- is_estimated INTEGER NOT NULL DEFAULT 0
```

- **缓存双档与长上下文阶梯定价**：严格区分 Anthropic 5 分钟缓存写（1.25×）与 1 小时缓存写（2×）；当单次总输入（`uncached + cache_read + cache_write`）跨过模型的长上下文阈值（如 200K / 272K）时，整次调用按高价档核算。  
- **诚实呈现未定价调用**：用量页按 `Task / Run / Source（Router vs Worker vs Team vs Memory）/ Model` 四维汇总；若存在 `cost_usd IS NULL` 的记录，总额旁显式显示 `≈ $1.20+（含 3 次未定价调用）`。  
- **真实解码速率（tok/s）**：同时记录 `ttft_ms`（首字延迟）与首字后的解码窗口，且并发 Worker/Teammate 的耗时窗口独立累加不重复计数。

### 7.4 轻量规则层出站隐私脱敏（仅正则、零本地大模型）

参考 [Magpie Privacy Masking](https://github.com/yetone/magpie/issues/195) 的双向占位符机制，同时**明确避开其 1.6GB 本地 NLP 模型导致的 CPU 飙升与 504 超时坑**（[\#4856](https://github.com/yetone/magpie/issues/4856)、[\#7721](https://github.com/yetone/magpie/issues/7721)）：

- **确定性稳定占位符**：`ModelClient` 出站前通过微秒级正则引擎扫描 API Key（含 `sk-`、`xx_sk_` 下划线前缀）、私钥、Bearer Token、以及用户在 `models.yaml` 自定义的脱敏正则，将其替换为会话内稳定占位符（如 `{{API_KEY_k3v9x2mq}}`）。  
- **保缓存 \+ 仅存内存 \+ 流式还原**：同一密钥在同一 Run 内永远映射到同一占位符（按固定规则优先级消解重叠），不打碎 Prompt Cache 与 Thinking Signature；明文与占位符的映射表**仅驻留内存、永不落盘**，流式回包文本与工具参数自动无损还原。

## 8\. 代码模块拆分与落地顺序（严守单文件 ≤ 500 行）

可直接按以下文件落入 `pegas-v2` 仓库，零破坏现有 11 张表与单进程目录结构：

| 文件路径 | 职责边界 | 预计行数 |
| :---- | :---- | :---- |
| `packages/contracts/src/router.ts` | `RouterDecisionSchema`（含 `workerProfile` / `executionMode` / `preferredCore`）、置信度阈值 | \~120 行 |
| `packages/contracts/src/memory.ts` | `MemoryItemSchema`（来源分级/同源/Tombstone）、只读三工具契约与整理建议卡 | \~140 行 |
| `packages/contracts/src/worker.ts` | `RegistrySchema`、`WorkerProfile`、`TeamEscalationEvent`、MCP Hub 配置契约 | \~150 行 |
| `packages/contracts/src/llm.ts` | `ModelsConfigSchema`、`ContextBreakdownSchema`（5 段 \+ counted/estimated）、`UsageRecordSchema` | \~140 行 |
| `server/src/llm/model-client.ts` | 多模型路由、5 分钟缓存粘性、分级冷却、错误保真与 `models.dev` 快照加载 | \~280 行 |
| `server/src/llm/usage-ledger.ts` | 5 维 Token 拆分、5m/1h 缓存与长上下文阶梯定价、unpriced 诚实汇总、tok/s 统计 | \~240 行 |
| `server/src/llm/privacy-redact.ts` | 纯正则确定性占位符脱敏、内存映射表、流式文本与工具参数还原 | \~150 行 |
| `server/src/domain/router.ts` | Stage 0 规则路由 \+ Stage 1 缓存友好组装 \+ LLM 决策校验 \+ FIFO 串行队列 | \~280 行 |
| `server/src/domain/context-assembler.ts` | `manual.md` \+ `pinned.md` 预算截断装配、5 段 Token 分布统计、冻结 `context-snapshot.json` | \~260 行 |
| `server/src/domain/memory-service.ts` | 三只读检索（含预算）、安全扫描、同源防回环、Tombstone 防复活、原子重渲染 `pinned.md` | \~380 行 |
| `server/src/storage/repositories/memory-repo.ts` | `memories` / `memories_fts` / `timeline_events_fts` 事务读写与替代链更新 | \~290 行 |
| `server/src/mcp/mcp-hub.ts` | 本地 MCP 共享池、按服务 `idleTimeoutSec`、`find_tools` / `call_tool` 折叠、目录卡片缓存 | \~360 行 |
| `server/src/workers/adapters/` | `claude-code.ts` / `codex.ts` / `builtin-loop.ts`（各自翻译 `registry.yaml` 与 MCP 配置） | 各 \~180 行 |
| `server/src/workers/team-worker.ts` | `TeamWorker` 黑盒调度、临时 `tasks.json` / `inbox/`、本地 Team Bus MCP 与 Watchdog 熔断 | \~320 行 |

### 推荐分步验证顺序（M1–M4）

1. **M1（Router 骨架 \+ `ModelClient` \+ Context/Usage 基础闭环）**：落地 `model-client.ts`、`usage-ledger.ts`、`router.ts`、`context-assembler.ts`（含 5 段拆解与 `counted/estimated` 标注）与 `builtin-loop`，第一时间看清每次调用的上下文构成与真实花费。  
2. **M2（只读 Memory MCP \+ MCP Hub \+ 规则出站脱敏）**：把 4 个只读检索工具封装为内置 Memory MCP，落地 `registry.yaml`、`mcp-hub.ts`（`find_tools` / `call_tool` 折叠与目录卡片）和 `privacy-redact.ts`，打通 Telegram Reply 直连。  
3. **M3（`pinned.md` 完整记忆闭环 \+ 异构 Core）**：启用 `memories_fts`（`trigram`）、`source_type`、Tombstone 防复活与交付卡确认；接入 `claude-code.ts` 与 `codex.ts` 两个异构适配器（本机有 Magpie 时直接指向 `127.0.0.1:3425`）。  
4. **M4（按需 `TeamWorker` \+ Watchdog 熔断）**：上线 `team-worker.ts`、本地 Team Bus MCP、`escalate_to_team` 确认门禁与轮次/Token 硬熔断，实现 Codex \+ Claude Code 跨模型互审。

### 明确延后至 V3 或舍弃的机制（保持架构克制）

- **延后至 V3**：Git \+ SQLite 双轨管理 `SKILL.md` 生效版本（等个人 Skill 超过 20 个再引入）；`sqlite-vec` 向量 \+ RRF 混合检索；MCP Code Mode（`run_code` 独立沙箱脚本执行）；独立四向协议翻译网关（本机直接复用 `yetone/magpie` 即可，不在 Pegas 内重复造轮子）。  
- **明确舍弃**：User / Agent / Project / Team 四维 RBAC、完整双时态模型、无人工确认的后台静默 Dreaming 改写、1.6GB 本地 NLP 隐私打码模型（高 CPU 与超时风险），以及全量工具静态塞入所有 Worker 上下文。