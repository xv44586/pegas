# **Pegas v2 产品规格与极简架构设计（v2.5 融合定稿版）**

状态：Ready-to-Build Master Architecture Spec（已融合 v2.2 全量规格 \+ v2.3 Always-On 原语升级：Event Inbox / Outbox / Follow-up 定时器 / Credential Proxy / 主进程 Git 边界 / 可配置 Auto Mode 风控 \+ v2.4 Worker Profile / Lead 编排 / MCP Hub 懒加载边界 \+ **Desk 书桌机制 & P2 单进程 Electron 桌面端** \+ v2.5 吸收 dsh-superagent 调度与演化机制（`observe` 试跑 / `handback` 退回 / 人类 `+1` 预留槽 / `base` 版本追踪））  
设计参考：融合 [Building always-on agents](https://claude.com/resources/articles/building-always-on-agents)、[How we built Claude Code auto mode](https://www.anthropic.com/research/claude-code-auto-mode) 与 [yetone/magpie](https://github.com/yetone/magpie) 一线工程实践；完整 SQL 迁移与 Zod 源码细节亦收录于 [Pegas v2.3 Always-On 原语架构增补设计](https://docs.google.com/document/d/1vV19VhEGAGguY1MJ7m5XvG5n7NlkJkvDI1QMedyR06c/edit?usp=drivesdk&ouid=100949043288403327152)  
设计原则：Foundational Thinking、Model the Domain、Boundary Discipline、Separate Before Serializing Shared State、Experience First、Subtract Before You Add、Never Block on the Human

# **1\. 产品定位、北极星与边界**

## **1.1 核心定位**

Pegas v2 是一个极简、克制的单用户常驻 Personal Agent（MVP 稳定自用后再向产品化演进）。用户通过统一对话入口表达意图，无需手动切换工作目录或管理 session；Pegas 通过事件驱动的休眠-唤醒循环（Event Inbox → Worker → Outbox），负责绑定项目与工作区、后台异步执行、按可配置权限与可逆性边界无人值守推进或挂起审批、交付可视觉检查的产物，并在必要时主动通知。

## **1.2 唯一真实检验标尺（北极星）**

所有里程碑以真实使用结果验收，不以 mock 测试数量作为完成标准：

1. **主力开发实战**：用 Pegas 端到端协助完成「智能玩具产品服务端」开发（支持并行任务、独立分支隔离、多仓只读联调、测试与 UI/接口视觉验收）。  
2. **日常个人事务**：稳定跑通高频个人事务——发视频链接下载整理入目录、发文章链接翻译分析写入指定目录、按需修改 Office 文档、粘贴报错截图排查，以及 Todo 提醒/定时触发/自主跟进。  
3. **自我迭代闭环**：将 Pegas 自身仓库登记为普通 Project，通过 Pegas 提出需求并完成开发验收，再经外部轻量升级脚本安全切换上线。

## **1.3 明确不做的事（Non-Goals）**

在北极星闭环跑通前，严格禁止引入以下复杂度：

* 不把重型常驻 Agent Team 作为操作系统主干（90% 日常任务走单 Router \+ 隔离 Worker；仅在 M4 把 3–5 人临时 Agent Team 封装为按需挂载的 TeamWorker 黑盒 Run，且不新增数据库表）。  
* 不做内嵌于主服务的复杂自修改发布平台与独立 Recovery HTTP API。  
* 不做 7 进程拆分（API/SSE、Inbox Worker、Outbox Dispatcher、Worker Pool、MCP Hub、Credential Proxy、Scheduler、Telegram Bot 全部收口进单一模块化主进程）。  
* 不做原生 iOS App、邮件双向网关、多 IM 并行适配（手机端首发只做 Telegram）。  
* 不做向量数据库、不做后台静默记忆蒸馏（不引入全自动 Dreaming，以每日简报整理卡 \+ 人工确认替代）。  
* 不做通用 HTTPS MITM 自签证书代理、不做重型第三方图形化插件商店与 1.6GB 本地 NLP 隐私打码模型（前端统一 Tailwind \+ Radix 基础组件，出站脱敏仅用微秒级正则）。

## **1.4 工程红线（吸取 v1 教训）**

* **单文件软上限**：业务代码单文件不超过 500 行，禁止再长出万行存储类或四千行页面组件。  
* **单一真相契约**：前后端共享 `packages/contracts`（Zod Schema），禁止手工拷贝类型与裸 `as T` 强转。  
* **零盲轮询**：服务端提供单条 SSE 事件流，前端统一使用 TanStack Query 管理服务端状态与缓存失效。  
* **零后端泄漏**：核心层与契约层仅使用泛化 `ExecutorId`（`string`），禁止出现具体执行器名称、协议常量或内部工具前缀；具体实现只在 Adapter 注册表声明。

# **2\. 核心领域模型与状态机**

## **2.1 两层核心抽象：Project \+ Task**

* **Project（长期主题容器）**：无"最终完成态"，仅手动归档。挂接物理工作目录（主仓 \+ 可选只读副仓）、默认执行器、分支合并策略、Worktree 初始化脚本、允许访问的外部连接清单、项目级权限策略覆盖与项目级隔离记忆。  
* **Task（一次可交付委托）**：一定有明确交付终点（哪怕跨越多天）。挂在某个 Project 下或作为独立杂务（`projectId = null`）。不存在"永不结束的长期 Task"。

## **2.2 核心 TypeScript 领域类型（`packages/contracts/src/domain.ts`）**

```
export type ExecutorId = string; // 品牌化执行器标识（builtin / claude_code / codex / dsh / pi 等），核心层不硬编码


export type WorkerProfileId = string; // 文件化可扩展角色标识（默认内置 coding / research / life_ops / general / lead），核心层不硬编码
|---|---|
export type MergePolicy = 'manual' | 'auto_on_green';
export type SourceChannel = 'web' | 'telegram' | 'scheduler' | 'webhook' | 'internal';

export interface ProjectWorkspaceRef {
  alias: string;
  path: string;
  isPrimary: boolean; // 主仓用于建 git worktree；副仓作为只读参考路径注入上下文
}

export interface Project {
  id: string;
  name: string;
  description: string;
  workspacePaths: ProjectWorkspaceRef[]; // Pegas 绝不往用户物理目录写内部元数据
  worktreeBootstrapCmd: string | null;   // 如 APFS cp -cR 零拷贝克隆 node_modules 与 .env
  defaultExecutor: ExecutorId;
  mergePolicy: MergePolicy;
  allowedConnectionIds: string[];        // 该项目允许 Worker 使用的外部账号连接（如 GitHub）
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type WorkspaceMode =
  | { kind: 'git_worktree'; repoPath: string; baseBranch: string }
  | { kind: 'directory'; targetPath: string }
  | { kind: 'none' };

export type TaskStatus =
  | 'clarifying'       // 模糊想法：Work Worker 读过环境后等待用户回答 1-2 个澄清问题
  | 'queued'           // 目标明确：等待 Worker 领取
  | 'running'          // 执行中
  | 'waiting_approval' // 不可逆操作 / 账号授权 / 升级 Team / 预算熔断 / Auto Mode 熔断：挂起并释放槽位等待用户决定
  | 'waiting_continue' // 工具步数触顶，等待接受部分结果、缩小范围或追加步数
  | 'completed'        // 已交付（未合并前可退回修改 reopen -> Run #2；已合并后衍生问题开新 Task）
  | 'failed'           // 执行失败或休眠中断（支持一键重试或一键改用 builtin 重跑）
  | 'cancelled';       // 用户主动中止

export interface Task {
  id: string;
  projectId: string | null; // 可变归属，非主键
  title: string;
  intent: string;
  clarifiedGoal: string | null;
  workspaceMode: WorkspaceMode;
  workerProfile: WorkerProfileId;
  executionMode: ExecutionMode;
  executorId: ExecutorId;
  status: TaskStatus;
  mergedAt: string | null;   // 区分「未合并返工(reopen)」与「已合并开新 Task」
  reopenedCount: number;
  upstreamTaskIds: string[]; // 已合并结案后衍生新 Task 继承上游最终交付摘要
  activeRunId: string | null;
  createdAt: string;
  updatedAt: string;
}

export type RunStatus =
  | 'queued'
  | 'running'
  | 'waiting_approval' // 强制 Park-and-Resume：落盘断点并释放进程与并发槽位
  | 'succeeded'
  | 'failed'
  | 'superseded'       // 被中途纠偏、升级 Team 或 Project 重绑替代
  | 'cancelled';

export interface Run {
  id: string;
  taskId: string | null;              // null 仅用于常驻只读 Chat Worker
  executorId: ExecutorId;
  executionMode: ExecutionMode;       // 'standard' | 'team'
  status: RunStatus;
  pgid: number | null;                // 独立进程组 ID，用于崩溃恢复与 /stop 秒杀
  leaseExpiresAt: string | null;      // 活跃心跳租约，用于启动时识别僵尸进程
  branchName: string | null;
  worktreePath: string | null;        // ~/.pegas/worktrees/<task-id>-<run-id>/
  worktreeCleanedAt: string | null;
  executorSessionRef: string | null;  // 仅由对应 Adapter 解释的不透明令牌
  contextSnapshotPath: string | null; // 冻结的脱敏上下文快照路径
  summary: string | null;
  errorMessage: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}
```

## **2.3 Task 状态迁移、Run 三结局与 Reopen 规则**

* **Run 的三种合法结局（`RunOutcomeSchema`）**：每次 Run 结束必须显式收口为以下三者之一（对齐 [Building always-on agents](https://claude.com/resources/articles/building-always-on-agents)）：  
  1. `emit_outbox`：将交付卡、回复或跟进提醒写入 `outbox_messages`。  
  2. `silent`：定时巡检或 `follow_up` 检查后确认无变化/无需打扰，静默退场，绝不向主时间线或 Telegram 灌水。  
  3. `park_for_approval`：发起审批后**强制落盘断点（`progress.md` \+ `executorSessionRef`）、立刻结束当前 Run 进程并释放并发 Worker 槽位**；等用户回复经 `event_inbox` 回流后派生新 Run 续跑，防止并发上限（默认 3）在夜间被挂起任务锁死。  
* **返工 vs 衍生新需求与单事 Run 谱系**：未合并的交付卡点击「退回修改（带批注）」直接 reopen 原 Task 并在原分支跑 Run \#2；已合并结案后发现新问题，自动开新 Task 并写入 `upstreamTaskIds` 继承旧交付摘要。`runs` 通过 `parent_run_id` / `trigger_kind`（`initial | retry_sibling | rework_child | resume_child | edit_origin`）/ `trigger_instruction` 维护单事内轻量谱系树，主对话保持线性并在交付卡原地提供轮次切换，用户输入支持局部编辑重发（纯 Chat 局部版本号、未合并 Task 触发 `edit_origin` 兄弟 Run、已合并 Task 派生新 Task）。  
* **Worker 回执与失败处理**：对话时间线从 Run 表读取实际启动时间和失败原因。Worker 启动或失败时经 SSE 刷新，历史回执在刷新后可回读。启动异常也保留失败 Run。最新失败 Run 的卡片支持人工重跑、切换执行器和查看档案；重跑针对该失败 Run 校验并创建新 Run。
* **拒绝审批不直接判死刑**：点击拒绝审批时支持附 1 行理由（如"改用内置库，不要装包"），将 `rejected + note` 经 `event_inbox` 喂回续跑 Run 让 Worker 调整方案，而不是直接杀掉 Task。  
* **Project 改绑**：非运行态直接改 `task.projectId` 并写 `project_reassigned`；运行中若物理目录未变则直接改绑，若仓库/目录绑错则中止旧 Run（`superseded`）→ 改绑新目录 → 用原意图起新 Run。

## **2.4 统一事件流、双向附件/产物、审批与记忆模型**

```
export type TimelineEventKind =
  | 'user_message'
  | 'assistant_reply'
  | 'clarification_question'
  | 'task_card'
  | 'approval_request'
  | 'approval_resolved'
  | 'delivery_card'
  | 'project_reassigned';

export type ApprovalActionKind =
  | 'git_merge'
  | 'git_push'
  | 'external_send'
  | 'destructive_fs'
  | 'install_capability'
  | 'connect_account'
  | 'escalate_to_team'   // StandardWorker 卡死/多假设冲突申请升级为异构 TeamWorker
  | 'budget_override'    // 触发单 Run 或每日预算/步数上限熔断
  | 'auto_guard_circuit' // Auto Mode 连续 3 次或累计 10 次拦截/分类器不可用熔断
  | 'system_change';

export type ArtifactDirection = 'inbound' | 'outbound';
export type ArtifactKind = 'screenshot' | 'diff' | 'test_output' | 'file' | 'report' | 'audio' | 'image' | 'diagram' | 'video' | 'doc_diff' | 'project';
```

* **项目引用（`project`）**：Worker 可发出 `artifact_produced`，或者在交付正文末附上 `pegas-project-artifacts` JSON 数组，便于只支持文本交付的 CLI 接入。RunManager 只核验本轮工作目录或显式授权目录内的真实 Git 根目录，并在成功交付事务中登记。任务完成后，认证用户可经 `POST /v1/tasks/:id/artifacts/project` 补登记本机 Git 根目录。卡片显示目录和登记时核验的分支、提交及来源；历史登记的提交按补登记时点记录。项目引用只读取 Git 元数据，与自动 Diff、工作区绑定和写权限独立。SQLite `010_project_artifacts.sql` 用可空 `project_json` 保存元数据，原有记录仍可读。

* **收件箱交付文件预览（UI-11）**：通过认证 API 读取成功 Run 的交付正文明确引用的文本文件。可预览的路径限于 Run 工作目录，经真实路径再次校验；Pegas 数据根仅允许传统的顶层报告和当前 Run 的受管 worktree 内文件。接口限 1 MiB，以纯文本响应，禁止读取隐藏文件、越界链接及非普通文件。前端 Markdown 使用 GFM，表格可横向滚动，关闭原始 HTML 和远程图片自动加载。

# **3\. 跨进程 ExecutorAdapter、异构 TeamWorker 与 Local Bridge 协议**

Pegas 主进程与所有外部/异构 CLI 执行器（builtin、claude\_code、codex、dsh、pi）之间通过 **Unix Domain Socket（Local Bridge）+ 本地 Streamable HTTP MCP** 通信：

## **3.1 跨进程边界协议**

Local Bridge 的项目读取按签发范围授权，纠偏和写操作只接受 SQLite 中仍持有事项的运行轮次。切换轮次时保留未消费的纠偏。Worker 的退回请求可以在自己的项目内继续流转，跨项目或全局操作交回主对话等待用户确认。

1. **Local Bridge（主进程监听 `~/.pegas/run-bridge.sock`）+ 内置只读 Memory MCP**：该端点作为同一数据目录的单实例占用标记。Windows 使用从数据目录真实路径派生的命名管道，macOS 和 Linux 使用该 Unix socket。只有成功取得 socket 的实例可以扫描/清理僵尸 Run 并启动调度器。若已有监听者，启动立即失败且不触碰任务状态；崩溃后遗留的无监听 socket 可清理后重试。Bridge 同时提供：
   * `memory_search(query, projectId?)` / `memory_read(memoryIds)` / `session_search(query)` / `searchTasks(query)`：均前置过滤 `status='active'` 与 Scope，单次 Run 硬限最多 6 次召回、单次 ≤ 1,000 tokens，所有异构 Worker 与 Team 成员共享只读通道，绝不并发直写 SQLite。  
   * `POST /bridge/request-approval`：提交审批并触发强制 `park_for_approval`（落盘断点、写 Outbox 审批卡、释放 Worker 槽位）。  
   * `POST /bridge/schedule-followup`：允许 Worker 在 Run 结束前自主设定一次性跟进定时器（`kind = 'follow_up'`，如 15 分钟后回查 PR CI）。  
   * `GET /bridge/poll-steer`：拉取未消费的用户插话指令。  
   * `POST /bridge/handback`：运行中或线程续接的 Worker 判定人类追问超出当前 Task 范围时，显式附带 `reason` 退回给 Pure Router 重新评估派单（Worker 持有该消息期间 Router 不抢答，仅 `/stop` 例外）。  
2. **安全凭证传递**：主进程为每次 Run 在 `~/.pegas/tmp/` 生成 0600 权限临时 capability 文件（含一次性随机凭据、socket 路径与 `runId`），通过不含敏感词的环境变量 `PEGAS_RUN_CAP_FILE` 注入子进程，Run 结束立即删除。子进程不持有任何第三方 API Key 或 Git 远程凭证。  
3. **统一 `ExecutorAdapter` 契约与缺二进制自动降级**：  
   * `dsh` 成功交付由本轮已提交的助手文本组成，并将终止帧复述的末段去重。流截断时，适配器从该项目的执行器私有目录只读恢复对应会话与本轮文本。终止帧仍负责审批、预算和失败语义。
   * `builtin` 为默认开箱执行器，内置 10 项基础工具：`read_file`、`write_file`、`edit_file`、`list_dir`、`run_shell`、`web_fetch`、`memory_search`、`memory_save`、`schedule_reminder`、`schedule_followup`。  
   * RunManager 启动外部 CLI Adapter 前先执行 `healthCheck()`，若目标二进制缺失自动回退 `builtin`；子进程必须绑定 `child.on('error')` 与完整 stderr/stdout 采集写入审计日志，并在失败卡片提供一键「改用 builtin 重跑」。  
   * **跨执行器通用断点文件（`progress.md`）**：长任务在 `~/.pegas/artifacts/<task-id>/progress.md` 维护结构化进度（已完成项 / 剩余项 / 关键决策 / 阻塞点），确保崩溃恢复或从 `claude_code` 降级到 `builtin` 时无需依赖不透明的 `executorSessionRef` 也能无缝续跑。  
4. **Profile-Run-Workspace 三层解耦与 Lead 编排边界**：Worker Run 为用完即焚的瞬时实例（普通任务默认走 `general.md`，禁止 Profile 拼接继承，仅支持单底座 Profile \+ 动态 `SKILL.md` 叠加）；跨领域复杂任务可路由给 `lead.md`（额外授予 `list_profiles` / `spawn_worker` 与 `max_depth: 1`），90% 采用 Subagent 树状委派、10% 按需挂载 TeamWorker；外部 CLI 通过 `~/.pegas/adapters.yaml` 统一注册与 `fallback: builtin` 自动降级，详细规范见独立文档 [Pegas V2 Worker Profile And Mcp Spec (v2.4 2026-11-29).md](https://docs.google.com/document/d/1h1XOWWv78PoS7V3LaWMCi6IGb_r5U1hndOnpNP_dUAU/edit?usp=drivesdk&ouid=100949043288403327152)。用户覆写内置 Profile 或系统 Prompt 时记录所基于的 `base` 版本；后续内置默认模板升级时，未改过的自动跟随，已覆写的在 Web UI 标记 `Default updated` 并展示 diff 供人工选择保留或采用新版。

## **3.2 按需挂载的异构 TeamWorker 黑盒（M4，零新增库表）**

* **触发边界**：仅由用户显式指令（`/team`）、高价值探索白名单，或 StandardWorker 连续卡死抛出 `escalate_to_team` 经人工审批通过后启动。  
* **黑盒运行模型**：TeamWorker 对外仍是一次标准 Run；运行期在 `~/.pegas/artifacts/<task-id>/<run-id>/team/` 下维护临时 `tasks.json`（带依赖解锁与文件锁）和 `inboxes/<member>.json`，写手成员各自使用独立 Git Worktree。  
* **跨 Core 协作总线（Team Bus MCP）**：主进程暴露临时本地 Streamable HTTP MCP 端点 `/mcp/team/:runId`（仅 4 个工具：`team_list_tasks`、`team_claim_task`、`team_send_message`、`team_read_inbox`），同时挂载给 `codex`、`claude_code` 等异构 Teammate 实现跨模型互审，收敛出唯一 `Run.summary` 后销毁临时子会话。  
* **Watchdog 硬熔断**：硬性限制单次 Team 最多 3–5 名成员、最多 3 轮互审及 Token 预算上限，触顶强制收敛输出。

# **4\. Memory 物理读写隔离、Context 透视、Token 账本与大模型周边**

## **4.1 `~/.pegas/` 隔离目录布局（绝不污染用户物理目录）**

```
~/.pegas/
├── pegas.sqlite                  # 唯一权威状态库（WAL 模式，14 张核心表 + 3 张 FTS5 虚表）
├── config.json                   # 非敏感服务配置与 PermissionPolicyConfig（密钥存系统 Keychain）
├── models.yaml                   # 四协议 Provider 池、角色槽位绑定（含 fast 分类器槽位）与单价覆盖

├── adapters.yaml                 # WorkerAdapter 声明式注册与降级配置
├── models-catalog.json           # models.dev 本地元数据快照缓存（离线可用）
├── registry.yaml                 # 统一 MCP / Skill / Profile 能力白名单注册表
├── mcp-hub-cards.json            # MCP Hub 零 LLM 能力目录卡片缓存
├── run-bridge.sock               # Local Bridge Unix Domain Socket
├── chat-workspace/               # 常驻 Chat Worker 专用隔离空目录（仓库树外）
├── memory/
│   ├── manual.md                 # L1 人写、系统只读（硬偏好/铁律，冲突时优先级最高）
│   └── pinned.md                 # L1 SQLite 单向生成、人只读（带容量水位头，原子 rename）
├── projects/<project-id>/
│   ├── manual.md                 # L2 项目级人写规则（系统只读）
│   └── pinned.md                 # L2 项目级库生热索引（单向重渲染）
├── skills/                       # 个人沉淀与按需安装的 SKILL.md 目录

├── profiles/                     # 静态 Role Profile（YAML Frontmatter + Markdown，含 general.md / lead.md）
├── tools/                        # 受管本地工具隔离环境（venv / bin / MCP）
├── inbox-files/<event-id>/       # 入站附件（图片 / PDF / Office / 语音）
├── artifacts/<task-id>/
│   ├── progress.md               # 跨 Run / 跨执行器通用断点进度文件
│   └── <run-id>/                 # 出站产物、context-snapshot.json、team/ 临时态
├── worktrees/<task-id>-<run-id>/ # 隔离 git worktree
├── backups/                      # VACUUM INTO 在线单文件备份
└── runtime/                      # .upgrade.lock / current / previous / releases/
```

## **4.2 防竞态、防漂移、Tombstone 与 Past Messages 防重复播报**

Electron 桌面窗口启用沙箱，主进程以允许的页面来源校验导航与 IPC，preload 通过受控配置接口提供连接信息。安装包内 Web 资源由绑定 127.0.0.1 的持久化渲染端口提供，IPC 仅对该渲染器的主窗口主 frame 开放。后端运行包与 SQLite 迁移随安装资源分发。桌面 workspace 的类型检查纳入构建门禁。

HTTP 显式记忆写入与 Worker 候选提议共用凭据和污染检查。Worker 的 `memory_save` 统一经候选服务入库，用户确认后生效。候选服务不可用时结束写入并返回明确错误。确认、删除与记忆文件刷新沿既有服务路径完成。

1. **物理读写隔离**：`manual.md` 人写系统只读、`pinned.md` SQLite 单向全量重渲染 \+ `fs.rename` 原子替换；Worker 启动一次性冻结快照（Frozen Snapshot）保 KV-Cache，结案只产 `candidate` 附在交付卡底部供人工确认。  
2. **来源分级与防污染**：`memories` 表记录 `source_type`（`user_explicit` / `external_obs` / `model_inferred`）与 `source_event_ids`（防 Recall Feedback Loop）；`external_obs` 绝不自动升格为偏好或指令；入库前经确定性安全扫描拦截注入文本与密钥片段。  
3. **Tombstone 墓碑防复活**：删除记忆同步写 `status='deleted'`、`content='[DELETED]'`、`deleted_at` 并清除 FTS5、重渲染 `pinned.md`；任何异步 `candidate` 落库前在同事务内校验 `content_hash` / `source_event_ids` 未命中 Tombstone。  
4. **Past Messages 防重复播报（v2.3 新增）**：定时任务或 `follow_up` 唤醒的 Run 启动时，从 `outbox_messages` 拉取最近 `status = 'sent'` 的 `summary_text` 摘要列表（`PastMessageDigestSchema`）注入上下文，避免后台巡检反复提醒已经告知过用户的事项。  
5. **时效记忆与过期自动归档（`MEM-05` 规格增补）**：`memories` 表经增量迁移 `006_memory_expiry.sql` 增加可空列 `expires_at` / `archived_at`（默认 `NULL` 永不过期），`memory_save` 支持可选 `until`（`YYYY-MM-DD` 或 ISO-8601）；到达截止时间后由 `SingleProcessScheduler` 与启动自检原子转入 `status = 'archived'`、移出 `memories_fts` 并原子重渲染受影响 `pinned.md`（同时查询链路叠加 `expires_at` 双重过滤），**不写 Tombstone** 保留原文可读且不阻断后续重建（详单见 `docs/tasks/mem-05-memory-until-auto-archive.md`）。

## **4.3 大模型四协议接入、Context Inspector、Token 账本与正则脱敏（吸收 yetone/magpie）**

预算判定以最近 24 小时的精确费用为准。SQLite 复用预编译语句，每次按实际时间边界及当前事务状态求和。

Worker 的内存上下文和冻结快照共用出站脱敏，覆盖任务、项目、历史与前序交付。降级上下文也使用同一脱敏器。

* **路由模型绑定**：渠道池保存时选定路由渠道，Stage 1 使用该渠道的默认模型。`PUT /v1/settings` 可同时显式提供 `routerModel` 覆盖默认值。只更新其他设置时保留覆盖值，继承渠道默认值的路由模型随该默认值更新。
* **四协议统一接入（`openai-chat` / `openai-responses` / `anthropic` / `gemini`）**：支持一键接入本机 [Magpie](https://github.com/yetone/magpie) 网关（`127.0.0.1:3425`）、自动 URL 归一化、实时拉取 `/models`、草稿直测连通性、`models.dev` 元数据快照、**5 分钟前缀缓存粘性**与按错误类型分级冷却；**严禁凭本地估算把 502/超时改写成 `context_length_exceeded`**。  
* **Context Inspector 五段拆解**：`context-snapshot.json` 展示 `systemPrompt / manualAndPinned / toolsAndMcp / taskAndHistory / toolResults` 五段占用、`fillRatio`、`cacheHitRatio`，严格标注 `counted` vs `estimated`，且解耦模型真实窗口与 `compactAtTokens`。  
* **生产级 Token 与成本账本**：`usage_records` 增量拆分 `uncached_input / output / reasoning / cache_read / cache_write_5m / cache_write_1h`，记录 `asked_model / served_model`、`ttft_ms / duration_ms`、`is_estimated`；支持长上下文阶梯定价，**无单价记 `NULL` 并标注"含 N 次未定价调用"，绝不伪装成 `$0.00`**。  
* **纯正则出站隐私脱敏（`PrivacyMasker`）**：所有出网 LLM 请求、快照与 Credential Proxy 响应统一经微秒级正则脱敏，同一密钥在单会话内映射为稳定占位符（如 `{{API_KEY_k3v9x2mq}}`）保 KV-Cache、映射表仅存内存不落盘、流式回包与工具参数自动无损还原。  
* **工具步数预算与费用熔断**。Worker 默认每轮可发起 200 次真实工具调用，达到 90% 时请求汇报。触顶时保存已观察到的结果，停止进程并释放槽位，Task 转为 `waiting_continue`。Web 决策支持接受部分结果、缩小范围和追加 1–100 次工具调用，续跑复用上轮工作目录。既有单轮与每日费用阈值继续生效。

# **5\. 统一能力注册表、MCP Hub 渐进式加载与附件边界**

* **三层能力供给（`registry.yaml`）**：核心内置工具（10 个，开箱即用） \+ 外部 MCP/软件按需对话式安装（落入 `~/.pegas/tools/` 并登记 `connections_and_capabilities`） \+ 个人习惯沉淀为 `skills/*/SKILL.md` 渐进按需加载。  
* **Pegas 本地 MCP Hub（`/mcp/hub/:runId`，吸收 [yetone/magpie](https://github.com/yetone/magpie) `mcp-router.md`）**：  
  * **高频直出 \+ 长尾折叠**：内置 Memory MCP 等 `alwaysEager: true` 工具始终扁平直出；当 Profile 挂载的外部 MCP 工具总数 **\> 10 个** 且目标 Core 无原生工具搜索时，Hub 自动折叠为静态顶层元工具 `find_tools` \+ `call_tool`（顶层 `tools[]` 不变，100% 保住 KV-Cache）。  
  * **防双层套娃**：Adapter 显式声明 `supportsNativeToolSearch / supportsNativeCodeMode`，已自带原生延迟加载的 Core 直接透传 `<server>__<tool>`。  
  * **零 LLM 能力目录卡片**：握手 `initialize.instructions` 自动拼装 ≤ 2,000 字符的 Server 摘要（缓存于 `mcp-hub-cards.json`），防止模型不知道背后有什么工具。  
  * **懒启动 \+ 按服务粒度 `idleTimeoutSec` \+ `direct` 逃生舱**：支持单服务配置 `-1` 保活（如 Chrome CDP）、`cwd` 敏感服务标为 `mode: direct` 在任务目录直连，且 `tools/call` 按 `<server>__<tool>` 前缀直连不触发全量上游重列举。  
  * **Skill 与 Tool 统一懒加载与双重权限判定**：Skill 与 Tool 统一采用懒加载契约（常驻 Memory 工具 \+ `search_skills` / `load_skill` \+ `find_tools` / `call_tool`），在检索与执行两处共用 `canUseTool(policy, tool)` 双重权限判定，且 `write` / `exec` 高危调用走 `auto-guard.ts` 预审与强制 `park_for_approval` 释放槽位，避免阻塞挂起 Worker。  
* **外部账号与多模态附件/ASR**：凭证存 OS Keychain，按 `Project.allowedConnectionIds` 最小授权；Web/Telegram 附件入库前校验大小/MIME/SHA-256，`server/src/domain/asr.ts` 抽象 `AsrProvider`（Whisper API / 本地 `whisper.cpp`）。

# **6\. 极简 SQLite 表结构（18 张核心表 \+ 3 张 FTS5 虚表）**

在 v2.2 的 13 张表（含 `schema_migrations`）基础上，v2.3 引入 `event_inbox` 与 `outbox_messages`，Desk 机制引入 `desks` 与 `desk_snapshots`，v2.5 引入 `observe_audit_logs`（并将 `schedules` / `desks` 升级支持 `dispatch_mode: off | observe | auto`），FTS5 统一采用支持中文的 `trigram`：

* **核心 18 表**：`schema_migrations`（元表）+ `kv_state`、`projects`、`tasks`、`runs`、`timeline_events`、`artifacts`、`approvals`、`run_audit_entries`、`memories`、`connections_and_capabilities`、`usage_records`、`schedules`（v2.3/v2.5 增强支持 `follow_up` 与 `dispatch_mode`）\+ **`event_inbox`**（v2.3）、**`outbox_messages`**（v2.3）\+ **`desks` / `desk_snapshots`**（书桌机制，Migration 004）\+ **`observe_audit_logs`**（v2.5 `observe` 试跑 `"would accept"` 审计日志，Migration 005）。  
* **3 张 FTS5 虚表（`tokenize = 'trigram'`）**：`memories_fts`、`timeline_events_fts`、`tasks_artifacts_fts`。

## **6.1 v2.3 常驻原语核心表摘要（完整 DDL 见 `002_always_on_primitives.sql`）**

* **`event_inbox`**：`id`、`source_channel`、`event_type`（`user_message | approval_reply | timer_fired | webhook_event | system_event`）、`dedupe_key UNIQUE`、`batch_key`（合批键）、`task_id`、`payload_json`、`status`（`pending | processing | done | failed | dead_letter`）、`batch_id`、`available_at`（支持 Telegram \+1500ms 防抖合批与退避重试）、`lease_owner / lease_expires_at`（单消费者租约与崩溃回收）、`attempt_count / max_attempts`。  
* **`outbox_messages`**：`id`、`target_channel`（`web | telegram | all`）、`priority`（`urgent | normal | digest | silent`）、`kind`、`task_id / run_id / timeline_event_id`、`dedupe_key UNIQUE`、`summary_text`（兼作 Past Messages 防重复播报摘要）、`payload_json`、`status`（`pending | deferred_dnd | sending | sent | suppressed | failed | dead_letter`）、`suppress_reason`（`read_on_other_channel | silent_run | rate_limited | merged_into_digest | task_cancelled`）、`deliver_after`、`external_message_id`（Telegram `message_id` 回绑）。  
* **`schedules`（增强版）**：`id`、`kind`（`schedule | follow_up`）、`created_by`（`user | agent | system`）、`title`、`prompt_or_action`、`project_id / task_id / source_run_id`、`cron_expr`（`schedule` 必填）、`timezone`、`next_fire_at`、`fire_count / max_fires`（`follow_up` 默认 1）、`quiet_if_no_change`（默认 1，无变化静默结束）、`status`、`metadata_json`（含 `cancelOnUserReply`）。

# **7\. Always-On 运行时闭环、安全风控与自迭代升级**

## **7.1 Always-On 事件驱动闭环（Inbox → Router/Worker → Outbox）**

常驻入箱逐条确认。异步消息在同一事务保存事项、待运行记录和来源时间线，重启会恢复尚未领取 Worker 槽位的记录。同步路由的入箱回执直接记为已处理。Telegram 确认送达后标记发件成功，失败按退避重试，超过上限进入死信。正在投递的旧结果不得覆盖用户取消状态。迁移 012 增加跟进索引和按实际到期时间检索的调度索引，已有计划保留原始时间文本以维持发生键。

1. **统一入站与防抖合批（`InboxWorker`）**：所有 Web 消息、Telegram 消息、审批回复、定时器触发与未来 Webhook 均先快速 ACK 写入 `event_inbox`。单一活跃 `InboxWorker` 按 `batch_key` 与 `available_at` 将短窗口（如 Telegram 1.5s）内连发的多条消息合批送入一次路由推理，彻底避免重复路由与重复建 Task；崩溃重启后超期租约自动回收重试。  
2. **Scheduler 单事务原子推进与试跑模式**。Scheduler 启动即扫描，此后定时检查到期计划。读到期行、按 `timer:<scheduleId>:<scheduledFor>` 去重写 Inbox 或简报 Outbox、推进计划或关闭一次性计划共用 SQLite 事务。提交后主动唤醒 AlwaysOnRuntime，周期轮询负责兜底。cron 可指定 IANA 时区，默认 UTC。错过多个周期时最多补发一次，下次按当前时间后的首个 cron 发生点计算。一次性跟进保留来源 Task 和 Project，生成关联的独立后台任务。已投递、尚未物化的事件在消费时再次检查 `auto`，`observe` 只记审计，`off` 跳过。
3. **Pure Router \+ 双类 Worker \+ 按需 TeamWorker**：  
   * **Pure Router（Stage 0 规则直连 \+ Stage 1 定长 ≤ 4,000t 分类器）**：永不直接执行工具，输出 `route_to_chat / direct_reply / create_task / continue_task / manage_meta`。Web 与 Telegram 统一进入 `/v1/messages`；明确 `taskId`/回复目标在 Stage 0 零 Token 直连。`manage_meta` 由 API 显式执行 `/tasks`、`/stop` 等任务管理动作，低置信或两次 JSON/schema 解析失败时向用户展示确认提示且不派发 Worker。审批与预算挂起任务只能通过各自决策卡恢复，普通消息不会创建新 Run。
   * **常驻只读 Chat Worker**：固定 `cwd` 为 `~/.pegas/chat-workspace/`；空闲超 30 分钟或超 24k token / 20 轮自动压缩重置；`manual.md`/`pinned.md` 变更时标记脏位重建。  
   * **Work Worker & 按需 TeamWorker**：并行 git worktree 经 **Port Allocator** 分配专属端口；并发 Worker 上限默认 3 \+1 人类优先预留槽（当 3 个常规槽位被后台或定时任务占满时，人类追问、纠偏或状态查询直接启用应急槽位并优先抢占下一个空闲槽位，防止交互被饿死）；发起审批或标记完成前检查未消费 steer 屏障。  
4. **持久化发件箱与防打扰节流（`OutboxDispatcher`）**：统一负责失败指数退避重试、夜间免打扰（`deferred_dnd`）到期后的摘要合并推送（Digest Pacing）、Web 端已读后抑制 Telegram 重复推送（`read_on_other_channel`），并尊重 `silent` 静默结局。
5. **对话交付（`publishWorkerDelivery`）**：首次执行、跟进新建与重跑共用完成入口。对话服务仅接受 Task 当前运行中的 Run，以 `runId` 去重，在同一 SQLite 事务内保存完整正文、任务状态、交付卡及 Outbox。卡片关联任务的发起消息，提交后才通过 SSE 告知客户端。完成事件已有 Task 与 Run 归属，可直接发布。
6. **V5 对话读取与实时订阅（UI-12）**。全局时间线和 `GET /v1/tasks/:id/events` 以 `before` 与 `beforeId` 续页。前端按任务订阅实时输出，重连时用分页回补此前已知位置之后的事件。Migration 011 在 `runs` 与 `timeline_events` 上新增可空 `turn_id` 供聚焦视图归组，旧数据兼容空值。任务归档通过 `POST /v1/tasks/:id/archive` 写入独立的 `ui_archived_at` 字段，执行状态、审批与 Outbox 各自保持原有生命周期。

## **7.2 崩溃恢复、防休眠与 Telegram 移动体验**

Worker 端口成对申请，失败撤销已占用端口。Git 工作区隔离初始化失败时停止执行，只有确认工作区未产生内容且 HEAD 未移动时才回滚。已经运行的工作区保留给历史交付读取与续跑。

* **启动崩溃自愈**。定时 Inbox 消费先事务写入当前 occurrence 的稳定 Task、queued Run 及来源事件。租约回收后重放使用同一身份。启动恢复可重派尚未启动的定时 queued Run。调度器分配后台槽位后，在调用 Adapter 前事务认领 queued Run 并切为 running。running 由既有启动清理终止可识别的孤儿进程组并记录失败，随后由人决定重跑。
* **审批和预算续跑恢复**。审批提交在同一 SQLite 事务中保存结论、排队的 `resume_child` Run 和该 Run 的续跑参数。参数包含原 Run、工作目录来源、会话及对应的目录授权或追加步数。启动按原 Run ID 重派，缺少续跑参数的记录标记为失败。事项切轮通过 SQLite 的当前 Run 条件更新认领。 审批操作绑定当前暂停轮次。未领取 Worker 槽位的续跑保留参数并可在重启后恢复；认领与移除持久化参数同事务提交。停机停止向等待队列分配槽位。
* **macOS 防休眠**：存在活跃 running 任务时自动挂载 `caffeinate -i -s`（绑定 error 事件），任务清空即释放。  
* **Telegram 原生富交付**：截图发原图、长报告/diff 发单页 HTML/Markdown 附件 \+ Inline Button（批准合并 / 退回修改 / 准许升级 Team），支持免打扰时段；Web 顶栏提供「实时汇报」弹窗、`Cmd+K` 全局检索与 3 步冷启动 Onboarding。

## **7.3 本地 Credential Proxy 与主进程 Git 边界（`server/src/security/credential-proxy.ts`）**

* **通道 A（MCP Hub 托管）**：外部 MCP 由主进程托管并注入 Keychain 凭证，Worker 只连 `/mcp/hub/:runId`。  
* **通道 B（具名反向代理）**：主进程暴露 `http://127.0.0.1:<port>/cred-proxy/:connectionId/*`，严格校验 `Project.allowedConnectionIds` 与连接绑定的 `allowedHosts` 白名单（防 SSRF 与凭证外泄），从 Keychain 注入真实 Header 转发，响应返回前经 `PrivacyMasker` 二次脱敏。  
* **通道 C（Git 远程操作全权收口主进程）**：Worker 在 worktree 内仅做本地读写与 `git commit`，**完全不持 `GH_TOKEN`/`SSH_AUTH_SOCK` 且不挂 `GIT_ASKPASS`**；所有 `git push / rebase / merge` 统一由主进程 `WorktreeManager` 按 `repoPath` 串行持锁执行，兼顾零凭证暴露与多分支冲突统一调度。

## **7.4 可配置权限策略与轻量 Auto Mode 风控（`server/src/security/auto-guard.ts`）**

风控输入在完整范围内检查，超出识别上限的观测和工具参数采取保守处置。

书桌挂起审批的事项、Run、摘要锁、等待快照及通知在同一事务提交，旧巡检退出时保留人工已提交的决定。审批放行时校验持久化摘要和当前挂起轮次。启动时让无法核验的旧审批过期并隐藏陈旧通知，原事项回到可重试状态，书桌按当前规则重新检查。

参考 [How we built Claude Code auto mode](https://www.anthropic.com/research/claude-code-auto-mode)，在 `config.json` 与项目级配置中通过 PermissionPolicyConfigSchema（packages/contracts/src/security.ts）支持 4 档策略：auto\_allow、auto\_allow\_and\_notify（隔离放行 \+ 写入 `outbox_messages` `priority='digest'` 次日简报集中告知）、`classifier`、`always_ask`（另设不可覆盖的 `hard_deny` 底层红线）：

* **默认策略边界**：`install_capability`（worktree / 受管 venv 内装包）与特性分支 `git_push_feature` 默认走 `auto_allow_and_notify`；保护分支 `git_push_protected`、`git_merge`、`external_send`、`connect_account`、`system_change` 锁死 `always_ask`；`shell_command` / `mcp_write` / `destructive_fs` 走 `classifier`。  
* **四层判定流水线**：L0 硬规则与策略层（0ms）→ L1 工作区内读写与只读工具快通（0ms）→ L2 轻量分类器（复用 `models.yaml` `fast` 槽位，**严格剥离 Agent 推理独白与外部工具返回值**，仅输入「Task 原始意图 \+ `manual.md` \+ 待审调用参数」，输出 `allow / block_and_redirect / escalate_to_human`）→ L3 熔断与 Fail-Closed（单 Run 连续拦截 3 次或累计 10 次、或分类器不可用时强制转 `park_for_approval` 释放槽位）。  
* **异构 Core 防双层审查**：`builtin` 全量走 `auto-guard.ts`；已自带 Auto Mode 的 `claude_code` 由 Pegas 守住 MCP Hub、Credential Proxy、主进程 Git 与宿主机沙箱（`sandbox-exec` / `bwrap`）外围边界。  
* **污点目标追踪与持久化写入防投毒（`AO-05` 规格增补）**：单次 Run 内通过确定性 `RunTaintTracker` 区分受信任输入（用户原话 / Steer / 项目白名单）与外部观测输出（网页 / Shell / 文件 / MCP），自动提取仅来源于外部文本的目标集合 `outsideOnlyTargets`；命中 `outsideOnlyTargets` 的外发/命令操作，以及接触外部内容后的跨 Run 持久化写入（`persistent_state_write`：`memory` / `schedule` / `desk` / `profile`），即使在 `workspace_auto` 模式下也禁止 L1 直放，强制进入 L2 专项 Rubric 审查或 Fail-Closed 挂起审批。操作参数超出扫描上限时拦截并提示拆分，外部观测扫描不完整时写操作须经人工确认（详单见 `docs/tasks/ao-05-auto-guard-taint-and-lasting-writes.md`）。

## **7.5 宿主机沙箱与 `pegas-upgrade.mjs` 安全升级**

升级器先构建独立候选、安装冻结的生产依赖，再暂停旧服务。排空状态包含正在启动及排队的 Worker、已进入的 HTTP 写入和后台工作。排空中断且旧进程仍存活时，恢复同一实例的读写。

* **停机与备份**：由部署方配置 `PEGAS_STOP_CMD` 与 `PEGAS_RESTART_CMD`。启动或回退命令通过 `PEGAS_RELEASE_DIR` 获得目标目录。确认旧实例和 HTTP 监听均已退出后，升级器短暂占用该数据目录的 Bridge socket，再做 SQLite 备份和切换。服务必须在打开 SQLite 之前持有同一个 socket。
* **候选验证**：候选由编译产物旁的发布 ID 标识。验证期间关闭写入和后台调度。就绪后更新 `previous` 并按进程身份开放候选写入。
* **失败恢复**：只在确认候选已停止且处于验证期间时替换数据库。保留失败候选的 SQLite 与 WAL，保留原备份。无法确定数据库所有权或激活结果时保留恢复状态和升级锁。旧版服务可用 `--skip-drain` 显式走停机路径，同样执行停机确认。通过独立方式启动的旧服务需要配置 `PEGAS_ROLLBACK_CMD` 恢复原实例。
* **Fail-Closed 鉴权与宿主机沙箱**：清洗 Worker 环境中的宿主凭据，限制 SQLite 与配置的访问范围。出站请求受目标和网络策略约束。

# **8\. 目录结构与 4 阶段落地里程碑**

```
pegas-v2/
├── packages/contracts/         # 唯一真相：Zod Schema（domain, router, memory, worker, llm, sse, always-on, security）
├── server/src/
│   ├── index.ts                # 单进程装配 + 崩溃自愈 + caffeinate 管理
│   ├── api/                    # projects, tasks, events, approvals, memories, usage, search, capabilities, sse, drain
│   ├── bridge/                 # Local Bridge socket / Windows named pipe (approval park / followup / steer)
│   ├── security/               # credential-proxy.ts（具名反代/Host白名单）+ auto-guard.ts（L0-L3 风控预审）
│   ├── mcp/                    # mcp-hub.ts（渐进式加载/目录卡片/按服务回收）+ memory-mcp.ts + team-bus-mcp.ts
│   ├── llm/                    # model-client.ts（四协议/Magpie预设/冷却）+ usage-ledger.ts + privacy-redact.ts
│   ├── channels/telegram/      # Long Polling + 游标去重 + 语音/图片/文件入站 + 富交付 + /tasks + /stop
│   ├── domain/                 # inbox-worker, outbox-dispatcher, pure-router, task-service, context-assembler, memory-service, asr, budget-guard, briefing
│   ├── executor/               # adapter.ts + port-allocator.ts + worktree-manager.ts（主进程 Git 锁）+ team-worker.ts + adapters/{builtin,claude-code,codex,dsh,pi}/
│   ├── storage/                # db.ts (TransactionManager) + migrations/ (001_init, 002_always_on_primitives) + repositories/
│   └── scheduler/              # 单事务扫描 schedules（周期 + follow_up）投递 event_inbox、Watchdog 巡检与过期 worktree 回收
├── web/src/                    # TanStack Query + SSE + Tailwind/Radix（单文件 < 400 行，含 Cmd+K / ContextInspector / LiveReport / UsagePage）
└── scripts/pegas-upgrade.mjs   # drain + 独立构建 + VACUUM INTO 备份 + 软链切换 + 含库回滚
```

| 阶段 | 核心交付 | 真实可验收闭环（Prove It Works） |
| :---- | :---- | :---- |
| **M1：核心闭环与 Always-On 底座** | `packages/contracts`（含 `always-on.ts`、`security.ts`）+ SQLite 14 表 \+ `InboxWorker`（合批/租约）+ `OutboxDispatcher` \+ 四协议 `ModelClient` \+ `builtin` 执行器 \+ Pure Router \+ Chat Worker \+ 5 段 Context 快照 \+ 用量账本 \+ Web 实时流 | Web 填好 Key 草稿直测通过 → 输入开发需求经 Inbox 建任务并在独立 worktree/端口执行 → SSE 看工具轨迹、Context 五段构成与真实费用 → 强制 Park-and-Resume 审批/交付卡/退回修改/急停闭环。 |
| **M2：安全边界、MCP Hub 与 Telegram** | `credential-proxy.ts` \+ 主进程 Git 推送/合并锁 \+ `auto-guard.ts`（L0–L3 与 `auto_allow_and_notify` 次日简报）+ `registry.yaml` \+ `mcp-hub.ts` \+ 内置只读 Memory MCP \+ 纯正则 `PrivacyMasker` \+ Telegram 富交付与免打扰汇总 \+ Playwright 截图 \+ `caffeinate` | 挂 15+ 外部 MCP 不撑爆上下文且子进程零真密钥；夜间装包/特性分支自动推进并汇总进次日简报；出门 Telegram 连发多条语音/图片自动合批并手机审批。 |
| **M3：隔离记忆闭环、Follow-up 与异构多核** | `manual.md` \+ `pinned.md` 物理隔离 \+ `trigram` FTS5 \+ `source_type`/Tombstone 防复活 \+ `schedule_followup` \+ Past Messages 防重复播报 \+ `progress.md` 跨核断点 \+ `Cmd+K` 全局检索 \+ 接入 `claude_code` / `codex` 适配器 | 个人记忆长期运行不竞态不漂移、删掉不复活；Worker 自主设跟进定时器查 CI、无变化静默结束；同一 Project 无缝切换 `builtin` / `claude_code` / `codex` 并凭 `progress.md` 续跑。 |
| **M4：按需异构 TeamWorker 与自迭代** | `team-worker.ts` \+ Team Bus MCP \+ `escalate_to_team` 审批 \+ Watchdog 轮次/Token 熔断 \+ `pegas-upgrade.mjs` 含库回滚 | 复杂任务按需拉起 Codex \+ Claude Code 跨模型互审；用 Pegas 推进「智能玩具服务端」开发，并用 Pegas 安全迭代升级 Pegas 自身。 |

# **9\. UI 交互规范：8 类工具轨迹、结构化调用结果与 Artifact 卡片**

为解决单次 Run 高频调用工具（10–30 次）时「看不清进度、找不到结果、满屏纯文本」的问题，前端（web/src/components/tool-trace/）与 SSE 契约（packages/contracts/src/sse.ts）统一采用以下三级信息架构：

## **9.1 8 类语义工具前缀图标与进行中动态 UI**

| 分类 (ToolCategory) | 典型工具 | 前缀图标 & 色系 | 进行中动态 UI（尊重 prefers-reduced-motion） | 展开后的结构化结果视图 (ToolStructuredResult) |
| :---- | :---- | :---- | :---- | :---- |
| `read` 读取 | `read_file`, `grep`, `glob` | `file-search` (Sky) | 柔脉冲呼吸边框 | 文件路径 \+ 行号代码片段（高亮命中行） |
| `edit` 编辑 | `edit_file`, `write_file`, `patch` | `file-pen-line` (Indigo) | 2px 左侧流动边框 | 红绿内联 Unified Diff \+ `+N -M` 统计徽章 |
| `terminal` 终端 | `bash`, `pnpm` | `terminal` (Amber) | `>_▋ 闪烁光标` | 暗色终端头 (`$ cmd` \+ exit code) \+ stdout/stderr（失败自动展开） |
| `test` 测试 | `vitest`, `pytest`, `tsc` | `flask-conical` (Emerald) | 流光进度条 (progress%) | 测试用例清单（✓/✗/⏳ \+ 单条耗时 ms）+ 通过率进度条 |
| `vision` 视觉 | `playwright`, `screenshot` | `camera` (Cyan) | 脉冲提示点 | 视口尺寸、console errors 计数、对比度校验与产物路径 |
| `git` Git 操作 | `git_worktree`, `git_rebase`, `git_diff` | `git-branch` (Violet) | 脉冲提示点 | 分支来源徽章 (`feat/* ← main`) \+ 文件增删行数 |
| `recall` 记忆召回 | `memory_search`, `session_search` | `brain` (Purple) | 脉冲提示点 | 命中记忆卡片（`#ID`、来源可信度标签、相关性分数与正文） |
| `media` 媒体/文档 | `asr_transcribe`, `yt-dlp`, `ffmpeg`, `python-docx` | `download` (Teal) | 三段音频波形条 | 格式/时长/大小徽章 \+ 转写文本或文档导出摘要 |

## **9.2 高密度 Run 轨迹折叠与筛选策略**

* **主时间线任务卡片**（无论 `running` 还是 `completed`）：均展示紧凑的 `Run #N · X 次工具调用` 摘要条与分类计数徽章，点击即可在卡片内展开或进入右侧抽屉。  
* **高频调用自动折叠**：当单次 Run 超过 4–5 次调用且未筛选分类时，自动折叠更早的成功步骤（`已折叠更早的 N 个工具调用`），始终保留最新步骤、运行中步骤与失败步骤可见。  
* **分类筛选与一键展开**：支持按 8 类工具即时过滤，每行折叠态均带单行 `resultSummary` 结果徽章，点击任意行即可展开结构化结果。

## **9.3 ArtifactKind 可视化交付卡片**

`packages/contracts/src/domain.ts` 的 `ArtifactKindSchema` 定义可登记类型。当前主要卡片包括 `screenshot`（灯箱放大 \+ 明暗双图对比）、diff（红绿比例条 \+ 可展开 Diff）、test\_output（通过率进度条 \+ 可展开日志）、report（字数徽章 \+ 摘要要点 \+ 落盘路径）、`file`（大小 \+ SHA-256 \+ 路径）、audio（交互播放/暂停波形 \+ 转写引文）、image（来源标签 \+ 分辨率）、`project`（目录、登记来源及 Git 提交）。

# **10\. 书桌（Desk）机制与 P2 单进程 Electron 桌面端**

完整设计详见 `docs/desk-mechanism-design.md` 与 `docs/desktop-client-guide.md`，与 v2.5 调度与风控体系融合规范如下：

* **目录即规则队列（`DESK.md` 只读）**：SQLite `desks` 表将本地目录与静态 Role Profile 绑定；`DeskWatcher` 仅扫描根目录与一级子目录，跳过隐藏目录、`_out/`、`node_modules` 与符号链接；无变化且非 `in_progress`/`interrupted` 时 **0 Token 硬短路**。
* **`dispatch_mode` 三档试跑融合（v2.5）**：书桌与定时规则统一支持 `off` / `observe` / `auto`；新建规则默认 `observe`（扫描命中后仅写 `observe_audit_logs` `"would accept"` 审计记录、不拉起 Worker），确认准确率后一键切换为 `auto` 执行。
* **防自激与审批门控**：`DeskRunner` 执行期间强制产物写入 `_out/`，结束后立刻重算目录指纹（Post-Run Re-Hash）回写 `desk_snapshots`；`approval_policy` 支持 `deny_on_prompt`（立即拒绝并失败）与 `ask_human`（落库审批并经 Outbox/SSE 推送审批卡片）；产出结果支持一键「转入对话（Promote）」升格为正式 Task。
* **单进程 Electron 桌面端（`desktop/`）**：与 `server` 通过本地 HTTP/SSE 契约解耦；支持单实例锁、macOS 登录 Shell `PATH` 继承、系统托盘 + `CmdOrCtrl+Shift+P` 全局唤起、60s 闲置销毁 `BrowserWindow` 轻量模式、休眠唤醒重连及 `PEGAS_REMOTE_URL` 远程连接模式。

# **11\. 工程棘轮门禁增补（`ENG-06` 规格）**

在不替换现有零容忍架构红线（`test/architecture-guard.test.ts` 中 `server/src` ≤ 500 行、零执行器泄漏、禁裸 `BEGIN IMMEDIATE`）的前提下，引入 Node **棘轮基线（Ratchets）** 系统（`scripts/checks/ratchets.mjs` + `scripts/checks/ratchets/*.mjs` + `.baseline.json`），直接挂载到 `test/architecture-guard.test.ts` 与 `pnpm check`：

* **新文件零容忍、旧文件只降不升**：未登记在基线中的新文件默认上限为 `0`；历史存量文件通过 `--freeze <rule>` 冻结基线，清理后通过 `--tighten [rule]` 只降不升收紧并自动移除归零条目。
* **首批落地规则**：`no-explicit-any`、`no-ts-suppress`、`no-silent-catch`、`web-file-lines`（将 `web/src` 400 行前端单文件软上限纳入棘轮）；桌面主进程与 preload 纳入 `no-explicit-any` 和 `no-ts-suppress`，复用仓库的 TypeScript 解析器区分类型关键字与同名值。详单见 `docs/tasks/eng-06-ratchets-governance.md`。
