# Pegas v2：Worker 身份边界、Lead 编排与 MCP Hub 懒加载规范（v2.4 对齐版）

> 本文保留 v2.4 的 Profile 与 MCP 设计。当前实现边界和外部 MCP 客户端缺口见[总体架构](architecture.md)与[工程待办](engineering-todo.md)。


> 适用基线：直接对接 [PEGAS-V2-ARCHITECTURE (v2.4 2026-11-29).md](https://docs.google.com/document/d/1s7kqzNz6x01YlJd_A5nIrxK7u0sHXjsfic0-l7nUZpQ/edit?usp=drivesdk&ouid=100949043288403327152) 工程红线：单进程、单用户、SQLite WAL 单一事实源（14 张核心表 \+ 3 张 FTS5 虚表，不新增表）、单文件 ≤ 500 行、前后端共享 `packages/contracts` Zod 契约、核心层零具体执行器泄漏、`Never Block on the Human`（强制 Park-and-Resume）。

---

## 1\. 核心原则：Profile、Run 与 Workspace 三层解耦

Pegas v2 不采用“常驻拟人化 Bot”模型，避免多 Bot 记忆分裂、上下文腐化以及人类被迫充当调度器。系统将能力定义、运行时实例与任务状态拆分为三层独立实体：

| 层级 | 是否持久化 | 存放位置 | 核心职责 |
| :---- | :---- | :---- | :---- |
| **Role Profile（静态配置）** | 是（文件即配置） | `~/.pegas/profiles/<role_id>.md` | 定义系统提示词、默认 `ExecutorId`、工具白名单、风险上限与默认技能 |
| **Worker Run（执行实例）** | 否（用完即焚） | 单次 Run 进程内存 | 绑定单个 Profile 按需拉起，执行完毕或挂起审批后立即销毁并释放槽位 |
| **Task Workspace（任务现场）** | 是（按任务维度） | `~/.pegas/artifacts/<task-id>/` \+ `worktrees/` \+ SQLite `runs` 表 | 承载 `progress.md`、`plan.md`、产物文件与 `team/` 临时态，支撑新实例无缝接盘 |
| **Unified Memory（统一记忆）** | 是（单一事实源） | SQLite（`manual.md` \+ `pinned.md`） | 所有 Worker 与 Team 成员共享同一记忆底座，仅通过只读 MCP 契约访问 |

---

## 2\. Profile 配置、组合规则与 Adapter 扩展

### 2.1 Profile 文件格式与 `WorkerProfileId` 泛化

* **契约泛化**：`packages/contracts/src/domain.ts` 中 `WorkerProfileId` 由硬编码联合类型调整为 `string`（内置默认角色：`general`、`coding`、`research`、`life_ops`、`lead`），与 `ExecutorId = string` 保持一致。  
* **文件即配置**：一角色一文件，存放在 `~/.pegas/profiles/<role_id>.md`，采用 **YAML Frontmatter（启动时 Zod 校验）+ Markdown 系统提示词** 格式，不进 SQLite 核心表。  
* **普通任务统一兜底**：引擎永远只有“绑定 Profile 拉起 Run”一条代码路径。未命中专属角色的普通任务统一落到 `general.md`，确保权限白名单、超时与只读记忆契约始终生效。  
* **三层供给来源**：内置 5 个核心角色开箱即用；用户可直接编辑 `.md` 文件定制；系统仅在高频模式出现时提出 Profile 草案，经人类确认后才落盘。

```
---
id: coding
name: 编码工程师
description: 负责代码实现、重构与单测编写，不负责开放式技术调研
executor_id: claude_code
max_risk: exec
allowed_tools:
  - mcp:pegas-memory/*
  - fs:workspace/*
  - cli:git
denied_tools: []
allowed_skills:
  - typescript-*
limits:
  max_turns: 30
  timeout_sec: 300
---

# 角色约束
仅在当前 Task 分配的 worktree 或指定目录内修改代码；跨执行器进度及时写入 progress.md；发现新的长期规范仅通过 candidate 提案提交，不直接改写记忆。
```

### 2.2 组合约束（禁止 Profile 继承或缝合）

* **单 Run 内组合**：固定选择 **1 个底座 Profile**（锁定 `ExecutorId` 与权限边界），运行时通过 `search_skills` / `load_skill` 按需挂载 0–N 个 `~/.pegas/skills/*/SKILL.md`。  
* **跨角色组合**：涉及跨权限域或需要多模型互审时，不拼接 Profile，而是交由 `lead` Profile 编排多个独立 Worker 接力或并行执行。

### 2.3 Adapter 极薄契约与配置化切换

* **代码层契约**：`server/src/executor/adapter.ts` 定义统一 `WorkerAdapter` 接口，包含 `healthCheck()`（启动探测）、`run(req): AsyncIterable<RunEvent>`（统一事件流）与 `abort()`（按 `-pgid` 清理进程组）。  
* **配置层注册**：在 `~/.pegas/adapters.yaml` 中声明 `default` 全局默认执行器，内置 `builtin` 引擎与通用外部 CLI 桥接器 `cli-bridge`。支持全局切换、按 Profile/Project 覆盖，以及启动探测失败时自动回退至 `fallback`（默认 `builtin`）。

```
default: builtin

adapters:
  builtin:
    type: builtin
    enabled: true

  claude_code:
    type: cli-bridge
    command: claude
    args: ["-p", "--output-format", "stream-json"]
    mcp_flag: "--mcp-config"
    supports_native_tool_search: true
    fallback: builtin
```

---

## 3\. Lead Worker 与多角色协作

Pure Router 保持极简，仅负责决策路由：单一领域任务直派专业 Profile，跨领域复杂任务可路由给 `~/.pegas/profiles/lead.md`。

* **Lead 的本质**：`lead.md` 是标准 Role Profile，仅在工具白名单中额外授予 `list_profiles`（只读各角色 `id` 与 `description` 摘要）、`spawn_worker` 与 `plan.md` 读写权限，并在 `limits` 中强制锁死 `max_depth: 1`（禁止嵌套套娃）与最大子任务数。  
* **双通道协作**：重产物（代码、调研文档、`plan.md`、`progress.md`）落盘至 `~/.pegas/artifacts/<task-id>/` 与独立 `worktree`，Worker 之间仅传文件路径；轻信令走本地 Team Bus MCP（`/mcp/team/:runId`），杜绝全量聊天记录互相转发。  
* **Subagent 与 Agent Team 统一底座**：两者复用同一套 Role Profile 与瞬时 Run 引擎，仅靠拉起时是否启用 `executionMode = 'team'` 区分：

| 协作模式 | 拓扑与通信 | 默认占比 | 适用场景 |
| :---- | :---- | :---- | :---- |
| **Subagent（默认 `standard`）** | 树状父子委派，子 Worker 之间不可见，仅返回产物路径与结果摘要 | \~90% | 可干净切分的并行调研、独立编码、单测执行 |
| **Agent Team（按需 `team`）** | 共享任务表 `tasks.json` \+ `/mcp/team/:runId`（4 个总线工具），支持跨模型互审 | \~10% | 边界模糊、强耦合、或触发 `escalate_to_team` 审批的复杂工程 |

---

## 4\. MCP Hub（`/mcp/hub/:runId`）与懒加载元工具契约

为避免多进程争抢 SQLite 锁、避免 50+ 工具 Schema 撑爆上下文，并 100% 保住前缀 KV-Cache，Pegas v2 在主进程内提供本地 Streamable HTTP MCP Hub（`/mcp/hub/:runId`）；对仅支持 stdio 的外部 CLI 提供极薄 `stdio-proxy` 转发脚本。

### 4.1 每次 Run 独立的隔离会话与凭证边界

Adapter 拉起外部 CLI 前，主进程在内存中创建 `RunMcpSession`，绑定 `ProfilePolicy`、`workspaceDir`、`AbortController` 与一次性随机凭据（写入 `~/.pegas/tmp/` 0600 临时 capability 文件并通过 `PEGAS_RUN_CAP_FILE` 注入，或生成临时 `--mcp-config <tmp> --strict-mcp-config`）。Run 结束或 `park_for_approval` 释放槽位时，立即吊销凭据并关闭该 Run 期间懒启动的所有外部 MCP 子进程句柄。

### 4.2 常驻内存工具 \+ 4 个懒加载元工具

顶层 `tools[]` 整场 Run 保持固定不变：

1. **常驻直出工具（`alwaysEager: true`）**：`memory_search`、`memory_read`、`session_search`、`searchTasks`，直连主进程 SQLite 只读契约（单次 Run 硬限最多 6 次召回、单次 ≤ 1,000 tokens）。  
2. **Skill 懒加载（2 个元工具）**：  
   * `search_skills(query, limit)`：按 `canUseSkill(policy, skillId)` 过滤后返回极简摘要（`id`、`name`、`description`、`tags`）。  
   * `load_skill(skill_id)`：按需读取 `~/.pegas/skills/<id>/SKILL.md` 正文，以 Tool Result 追加至对话末尾，不破坏前缀缓存。  
3. **Tool 懒加载（2 个元工具，防双层套娃）**：  
   * 当 Profile 挂载的外部 MCP 工具总数 **\> 10 个** 且 `adapter.supports_native_tool_search === false` 时，自动折叠为 `find_tools(query, limit)` \+ `call_tool(tool_id, args)`。  
   * 已支持原生延迟搜索的 Adapter（如 `claude_code`）直接透传 `<server>__<tool>`，由 Hub 在 `tools/call` 入口执行权限与风控拦截。

### 4.3 Zod 契约与双重权限判定（`packages/contracts/src/meta-tools.ts`）

`canUseTool(policy, tool)` 在检索（`find_tools`）与执行（`call_tool`）两处共用同一口径，防止模型盲猜 `tool_id` 越权：

1. 若命中 `denied_tools`，直接拒绝。  
2. 若工具 `risk_level` 高于 `policy.max_risk`（`readonly < write < exec`），直接拒绝。  
3. 若匹配 `allowed_tools`（支持精确匹配或前缀通配符 `*`），则放行。

---

## 5\. 风控预审与 Park-and-Resume 审批闭环

在 `mcp-hub.ts` 处理 `call_tool`（或原生透传 `tools/call`）时，若目标工具 `risk_level` 为 `write` 或 `exec`，**禁止长时间阻塞挂起 Worker 进程**，而是与 v2.3 的 `auto-guard.ts` \+ `Park-and-Resume` 机制无缝闭环：

1. **Auto Mode 四层预审（`auto-guard.ts`）**：  
   * **L0/L1（0ms）**：校验 `hard_deny` 底层红线与 `PermissionPolicyConfig`；工作区内读写与只读工具直接快通。  
   * **L2（轻量分类器）**：命中 `classifier` 策略时，调用 `models.yaml` `fast` 槽位（严格剥离推理独白与外部返回，仅输入「Task 原始意图 \+ `manual.md` \+ 待审调用参数」），输出 `allow`、`block_and_redirect`（退回原因让 Worker 换方案）或 `escalate_to_human`。  
   * **策略自动通知**：命中 `auto_allow_and_notify`（如 worktree 内装包、特性分支 push）直接放行并写入 `outbox_messages`（`priority='digest'`）汇总进次日简报。  
2. **强制 Park-and-Resume（`always_ask` / `escalate_to_human` / L3 熔断）**：  
   * 调用 `POST /bridge/request-approval` 落盘当前断点（更新 `~/.pegas/artifacts/<task-id>/progress.md` 与 `executorSessionRef`）。  
   * 写入 `approvals` 与 `outbox_messages`，通过 `OutboxDispatcher` 同步推送至 Telegram（Inline Keyboard）与 Web UI 审批卡片（提供 `allow_once`、`allow_for_run`、`deny` 及可选 1 行拒绝理由）。  
   * **立即结束当前 Run 进程并释放并发 Worker 槽位**（防止并发上限 3 被挂起任务锁死）。  
3. **异步回流续跑**：用户在 Telegram 或 Web UI 任意一端点击审批后，另一端卡片自动同步为已处理状态；`approval_reply` 经 `event_inbox` 回流，携带审批结果或拒绝理由派生新 Run 依据 `progress.md` 无缝续跑。