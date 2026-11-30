# **openhanako「书桌（Desk）」机制深度调研**

调研基准：[liliMozi/openhanako](https://github.com/liliMozi/openhanako/tree/9a6cabf)（分支 `main`，提交 `9a6cabf`）

# **1\. 核心结论：双轨分离架构**

openhanako 的「书桌（Desk）」并不是基于 fs.watch 或 chokidar 的实时文件触发器，而是一套将**界面响应**与**后台 Agent 推理**彻底解耦的双轨系统：

* **轨道 A（UI 实时文件监听，仅刷界面、不触发 LLM）**：桌面端 [workspace-watch-registry.cjs](https://github.com/liliMozi/openhanako/blob/9a6cabf/desktop/workspace-watch-registry.cjs)（基于 chokidar，`depth: 0`，80ms 防抖）与服务端 [resource-watch-registry.ts](https://github.com/liliMozi/openhanako/blob/9a6cabf/lib/resource-io/resource-watch-registry.ts)（基于 `fs.watch`，引用计数 `refCount` \+ 80ms 防抖）负责实时刷新前端书桌文件树，**绝不触发任何 Agent 执行**，从而避免了用户频繁保存文件引发的推理风暴。  
* **轨道 B（Per-Agent 并行心跳巡检，驱动后台行动）**：真正实现"监控书桌变化并触发行动"的是 [hub/scheduler.ts](https://github.com/liliMozi/openhanako/blob/9a6cabf/hub/scheduler.ts) 中的多 Agent 心跳调度器。每个 Agent 在各自配置中维护独立的 `desk.home_folder`（见 [core/config-coordinator.ts](https://github.com/liliMozi/openhanako/blob/9a6cabf/core/config-coordinator.ts)，禁止跨 Agent 隐式继承）、`desk.heartbeat_enabled`（默认 `false`）和 `desk.heartbeat_interval`（默认 **31 分钟**，刻意选用质数错开整点 Cron，支持 1–120 分钟）。调度器为每个 Agent 创建独立的 `Heartbeat` 实例并存入 `_heartbeats: Map<agentId, Heartbeat>`，按时间槽对齐（`delay = INTERVAL - (now % INTERVAL)`）在后台并行运行，不依赖 UI 焦点 Agent。单次巡检超时限制为 **5 分钟**，手动触发带 **2 分钟冷却**，并有重入锁防并发叠跑。

# **2\. 两阶段巡检与「笺（jian.md）」机制**

每次心跳 `_doBeat()` 在 [lib/desk/heartbeat.ts](https://github.com/liliMozi/openhanako/blob/9a6cabf/lib/desk/heartbeat.ts) 中严格分两个阶段执行：

## **Phase 1：工作台全景巡检**

1. **浅层快照 Diff**：扫描书桌根目录（浅层 `readdir`，排除 `.` 开头隐藏文件与产物目录 `OH-Works/`），与内存中的 `_lastDeskSnapshot: Map<name, mtimeMs>` 比对，算出 `added / modified / removed`。  
2. **上下文拼装**：将差量文件列表、注意力清单 `{agentDir}/desk/overwatch.md` 与近期巡检日志 `OH-Works/{agent}的巡检/patrol-log.md`（自动截断保留最近 50 条，支持 UTF-8 / GBK 容错解码）拼入系统巡检 Prompt。  
3. **受控日志工具**：禁止 LLM 直接编辑 `patrol-log.md`，而是动态注入专用工具 `patrol_update_log(status, note)`，由程序统一写入时间戳并做归一化。  
4. **始终执行特性**：无论根目录文件是否有变化，Phase 1 都会触发一次 LLM 巡检，让 Agent 结合记忆自主判断是否有可主动处理的事项或自主学习任务。

## **Phase 2：`jian.md` 笺目录扫描与隔离执行**

「笺（`jian.md`）」是书桌最具特色的机制——用户在任意子目录放入 `jian.md` 写明自然语言指令，即可让不同目录触发不同的自动化动作：

1. **浅层扫描范围**：`scanJianDirs()` 扫描书桌根目录及所有**一级子目录**，跳过隐藏目录、`OH-Works/` 和符号链接（`lstatSync().isSymbolicLink()`，防目录逃逸）。  
2. **双指纹注册表**：在 `{agentDir}/desk/jian-registry.json` 为每个含 `jian.md` 的目录持久化两个 12 位 MD5 短指纹：`jianHash`（`jian.md` 正文哈希）与 `filesHash`（目录下其余文件 `name:mtime` 拼接哈希）。  
3. **指令与状态同文件分层**：`jian.md` 上半部分为用户手写指令，下半部分由系统通过 HTML 注释边界 `<!-- exec-log --> ... <!-- /exec-log -->` 维护上次执行状态。  
4. **专用状态工具与语义快照对比**：巡检时禁止 LLM 直接修改 `jian.md`，而是注入 `jian_update_status(status, progress, note)` 工具（状态枚举 `in_progress / completed / skipped / failed`）。程序会自动把本轮开始时的用户指令原文固化到 `jian-snapshot` 代码块中。下次巡检时，Prompt 要求 LLM 将当前 `jian.md` 正文与上次 `jian-snapshot` 做**语义比对**：  
   * 仅标点、错别字或轻微措辞调整且上次状态为 `completed` → 视为同一任务，跳过不调用任何工具。  
   * 目标、次数、周期、范围、条件或对象变化 → 视为新任务，忽略旧状态重新执行。  
   * 上次状态为 `in_progress`（如进度 `4/5`）→ 续跑下一阶段直至 `completed`。

# **3\. 防自激振荡、隔离执行与活动升格**

让 Agent 监控目录又往目录里写产物，工程上最大的风险是**自激振荡（Self-Oscillation）**。openhanako 采用两道防线和一套隔离闭环来解决：

1. **产物目录硬隔离（Phase 1）**：[shared/workspace-output.cjs](https://github.com/liliMozi/openhanako/blob/9a6cabf/shared/workspace-output.cjs) 定义统一产物根目录 `OH-Works/`，Agent 的巡检日志与主动产出全部落盘于此，根目录快照扫描直接跳过它。  
2. **执行后重算指纹（Phase 2）**：`_processJianChanges()` 在某个笺目录执行成功后，**立刻重新扫描该目录的文件与 `jian.md`**，将执行后的最新 `filesHash` 和 `jianHash` 写入 `jian-registry.json`，彻底抵消 Agent 自身改文件或更新 `exec-log` 带来的哈希变化。  
3. **后台隔离执行与活动台账**：所有心跳与笺执行均走 [core/session-coordinator.ts](https://github.com/liliMozi/openhanako/blob/9a6cabf/core/session-coordinator.ts) 的 `executeIsolated()`，在 `{agentDir}/activity/` 生成独立 `.jsonl` 会话（headless 模式，绝不污染前台对话）。执行摘要记录在 [lib/desk/activity-store.ts](https://github.com/liliMozi/openhanako/blob/9a6cabf/lib/desk/activity-store.ts) 的 `activities.json` 中（原子写入，上限 100 条自动连带清理旧 `.jsonl`，启动时将遗留 `running` 自动收敛为 `interrupted`，并提供 20 分钟超时收敛）。  
4. **一键升格（Promote）**：通过 [server/routes/desk.ts](https://github.com/liliMozi/openhanako/blob/9a6cabf/server/routes/desk.ts) 的 `POST /desk/activities/:id/promote`，用户可以将任意一次后台巡检会话直接从 `activity/` 移入正式 `sessions/`，无缝转为前台可继续追问的普通对话。  
5. **与 Cron 的边界划分**：书桌巡检（Heartbeat）归属单个 Agent 及其 `home_folder`；定时任务由 [lib/desk/cron-scheduler.ts](https://github.com/liliMozi/openhanako/blob/9a6cabf/lib/desk/cron-scheduler.ts) 在 Studio 全局层每 60 秒确定性轮询，执行时强制 `approvalPolicy: "deny_on_prompt"`（遇高危动作直接拒绝而非无人值守挂起）。

# **4\. 源码中观察到的权衡与局限**

1. **无变化仍持续唤起 LLM**：Phase 1 无论文件是否变化均会执行；Phase 2 的 `_detectJianChanges()`（[lib/desk/heartbeat.ts](https://github.com/liliMozi/openhanako/blob/9a6cabf/lib/desk/heartbeat.ts) 第 772–773 行）即使 `jianChanged` 与 `filesChanged` 均为 `false`，仍会将目录推入执行队列，依赖 Prompt 规则做软跳过，在多书桌高频巡检场景下会带来持续的后台 Token 开销。  
2. **状态回写修改用户文件**：`jian_update_status` 将 `<!-- exec-log -->` 块直接写回用户手写的 `jian.md`，在用户同时编辑或用 Git 管理目录时容易产生冲突或格式污染。  
3. **仅支持轮询触发后台任务**：由于轨道 A 与轨道 B 完全分离，即便希望某个目录在丢入文件后几秒内响应，也必须等待下一次心跳周期（或手动点触发）。

# **5\. 核心源码映射表**

| 源码模块 | 核心职责 | 关键参数 / 实现细节 |
| :---- | :---- | :---- |
| [hub/scheduler.ts](https://github.com/liliMozi/openhanako/blob/9a6cabf/hub/scheduler.ts) | 多 Agent 心跳调度与 Studio Cron 编排 | `_heartbeats` 并行映射；Cron 强制 `deny_on_prompt` |
| [lib/desk/heartbeat.ts](https://github.com/liliMozi/openhanako/blob/9a6cabf/lib/desk/heartbeat.ts) | 两阶段巡检、`jian.md` 扫描、状态工具注入 | 默认 31m 间隔、5m 超时、2m 冷却；`patrol_update_log` / `jian_update_status` |
| [lib/desk/activity-store.ts](https://github.com/liliMozi/openhanako/blob/9a6cabf/lib/desk/activity-store.ts) | 后台活动元数据台账与生命周期收敛 | 原子写 `activities.json`；上限 100 条；20m 超时与 `interrupted` 回收 |
| [core/session-coordinator.ts](https://github.com/liliMozi/openhanako/blob/9a6cabf/core/session-coordinator.ts) | 后台隔离会话执行与活动升格 | `executeIsolated()` 写 `activity/*.jsonl`；`promoteActivitySession()` |
| [core/config-coordinator.ts](https://github.com/liliMozi/openhanako/blob/9a6cabf/core/config-coordinator.ts) | Per-Agent 书桌目录绑定与隔离 | `getHomeFolder(agentId)` 读 `desk.home_folder`，禁止跨 Agent 继承 |
| [shared/workspace-output.cjs](https://github.com/liliMozi/openhanako/blob/9a6cabf/shared/workspace-output.cjs) | 工作区产物目录规范 | 统一根目录 `OH-Works/`，防止巡检自激振荡 |
| [server/routes/desk.ts](https://github.com/liliMozi/openhanako/blob/9a6cabf/server/routes/desk.ts) | 书桌 HTTP API | `GET/POST /desk/jian`、`POST /desk/heartbeat`、`POST /desk/activities/:id/promote` |
| [desktop/workspace-watch-registry.cjs](https://github.com/liliMozi/openhanako/blob/9a6cabf/desktop/workspace-watch-registry.cjs) | 桌面端 UI 实时文件监听 | chokidar，`depth: 0`，80ms 防抖，仅刷前端 |
| [lib/resource-io/resource-watch-registry.ts](https://github.com/liliMozi/openhanako/blob/9a6cabf/lib/resource-io/resource-watch-registry.ts) | 服务端资源实时监听 | `fs.watch`，引用计数 `refCount`，80ms 防抖 |
| [lib/desk/cron-scheduler.ts](https://github.com/liliMozi/openhanako/blob/9a6cabf/lib/desk/cron-scheduler.ts) | 确定性定时任务调度器 | 60s 轮询，不涉及 LLM，超时 `AbortController` 中止 |

