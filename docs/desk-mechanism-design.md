# **Pegas v2 借鉴「书桌」机制设计方案**

> 本文保留书桌的原始设计。2.8.0 的审批快照、当前 Run 与参数锁在同一事务发布，恢复规则以[总体架构](architecture.md)和 [AO-09 验收](tasks/ao-09-v280-approval-lock.md)为准。


关联调研：[openhanako「书桌」机制深度调研](https://docs.google.com/document/d/1flY1LMhHpMJztLV11XQywyGdurMMDsoyovcaIyL4ggo/edit)（基于 [liliMozi/openhanako](https://github.com/liliMozi/openhanako/tree/9a6cabf) 提交 9a6cabf）目标架构：pegas-v2（TypeScript \+ Zod \+ SQLite WAL 单一事实源 \+ Role Profile / Ephemeral Worker Run 解耦 \+ Local MCP Gateway 7 固定工具 \+ ApprovalGate）

# **1\. 值得借鉴的核心设计 vs. 必须做的减法**

Pegas v2 严守**单进程、单用户、`Subtract Before You Add`、单文件 ≤ 500 行、SQLite 单一事实源、热记忆人类写/系统只读、MCP 7 个固定工具保 KV-Cache** 的工程红线。吸收 openhanako「书桌」机制时，应取其交互隐喻与工程防线，砍掉常驻多 Agent 与文件回写包袱。

## **值得直接吸收的 4 个设计**

* **目录即规则队列（`DESK.md`）**：沿用 openhanako [lib/desk/heartbeat.ts](https://github.com/liliMozi/openhanako/blob/9a6cabf/lib/desk/heartbeat.ts) 的 `jian.md` 交互心智——用户在任意书桌根目录或一级子目录放一份 Markdown 规则文件，不同目录自动触发不同任务，零学习成本。  
* **双道防自激振荡机制**：保留 openhanako 的两条黄金法则——产物目录硬隔离（参考 [shared/workspace-output.cjs](https://github.com/liliMozi/openhanako/blob/9a6cabf/shared/workspace-output.cjs) 的 `OH-Works/`，Pegas 约定 `_out/`）+ 执行完成后立刻重算目录指纹写回基线。  
* **语义快照对比 \+ 续跑状态机**：保留上次规则原文快照与 `in_progress / completed / skipped / failed` 状态枚举，防止改一个错别字就重跑已完成任务，同时支持多轮分批续跑（如 `3/5`）。  
* **后台隔离执行 \+ 一键升格（Promote）**：借鉴 [core/session-coordinator.ts](https://github.com/liliMozi/openhanako/blob/9a6cabf/core/session-coordinator.ts) 与 [server/routes/desk.ts](https://github.com/liliMozi/openhanako/blob/9a6cabf/server/routes/desk.ts) 的升格体验——后台巡检不污染前台聊天，但用户看到交付卡片后可一键转入正式 `workspaces/<task_id>/` 继续对话。

## **必须改造的 3 个痛点（与 openhanako 对照）**

| 设计维度 | openhanako 现行实现 | Pegas v2 改造规格 |
| :---- | :---- | :---- |
| 角色与目录绑定 | 每个常驻 Agent 配置 `desk.home_folder` \+ 独立 `Heartbeat` 实例（[hub/scheduler.ts](https://github.com/liliMozi/openhanako/blob/9a6cabf/hub/scheduler.ts)） | SQLite `desks` 表将 `(dir_path, role_id)` 绑定到静态 `config/profiles/<role_id>.md`，命中变化才起 Ephemeral Worker Run，不造常驻 Agent |
| 触发与去重 | 仅 31m 轮询；无变化仍唤起 LLM 做 Prompt 软跳过（[lib/desk/heartbeat.ts](https://github.com/liliMozi/openhanako/blob/9a6cabf/lib/desk/heartbeat.ts) 第 772 行） | 支持 `poll` 与 `fs_watch`（3–5s 防抖合批）双模式；SQLite 指纹硬短路，无变化且非 `in_progress` 时 **0 Token 直接跳过** |
| 规则与状态存储 | 把 `<!-- exec-log -->` 写回用户手写的 `jian.md` | `DESK.md` **严格保持系统只读**（对齐 `manual.md` 铁律）；规则快照、状态、进度与指纹全部入 SQLite `desk_snapshots` 表 |
| 工具与 KV-Cache | 每次巡检动态拼接 `patrol_update_log` / `jian_update_status` | 严守 Local MCP Gateway **7 个固定工具**契约；状态上报走 `invoke_tool` 懒加载 `desk_report_status` 或解析结构化输出，绝不破坏 KV-Cache |
| 后台权限门控 | Heartbeat 默认放行；Cron 强制 `deny_on_prompt` | 复用 `canUseTool` 双阶段拦截 \+ `ApprovalGate`，按书桌配置 `deny_on_prompt`（静默拒绝高危）或 `ask_human`（推 Telegram / Web UI 审批卡片） |

# **2\. 数据模型设计（SQLite \+ Zod）**

## **2.1 SQLite 建表迁移（新增 2 张表）**

```
-- 1. 书桌配置表：将本地目录绑定到静态 Role Profile
CREATE TABLE IF NOT EXISTS desks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  dir_path TEXT NOT NULL UNIQUE,          -- 规范化后的绝对路径
  role_id TEXT NOT NULL DEFAULT 'general',-- 对应 config/profiles/<role_id>.md
  rules_filename TEXT NOT NULL DEFAULT 'DESK.md',
  output_dirname TEXT NOT NULL DEFAULT '_out',
  trigger_mode TEXT NOT NULL DEFAULT 'poll' CHECK (trigger_mode IN ('poll', 'fs_watch')),
  interval_min INTEGER NOT NULL DEFAULT 31 CHECK (interval_min BETWEEN 1 AND 1440),
  debounce_ms INTEGER NOT NULL DEFAULT 4000,
  approval_policy TEXT NOT NULL DEFAULT 'deny_on_prompt' CHECK (approval_policy IN ('deny_on_prompt', 'ask_human')),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 2. 目录状态与指纹快照表：承担确定性短路、防自激与进度持久化
CREATE TABLE IF NOT EXISTS desk_snapshots (
  desk_id TEXT NOT NULL REFERENCES desks(id) ON DELETE CASCADE,
  subdir TEXT NOT NULL,                   -- '.' 表示根目录，其余为一级子目录名
  rule_hash TEXT NOT NULL,                -- DESK.md 的 16 位 sha256 摘要
  rule_snapshot TEXT NOT NULL,            -- 上次执行开始时的 DESK.md 原文（供语义比对）
  files_hash TEXT NOT NULL,               -- 目录下其余文件 name:size:mtimeMs 排序拼接后的 sha256
  files_manifest_json TEXT NOT NULL,      -- 上次文件列表 JSON，用于计算 added/modified/removed
  status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'running', 'in_progress', 'completed', 'skipped', 'failed', 'interrupted')),
  progress TEXT,                          -- 如 '3/5'
  last_note TEXT,                         -- 一句话执行摘要
  last_run_id TEXT,                       -- 关联最近一次 Ephemeral Worker Run ID
  last_checked_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (desk_id, subdir)
);
```

## **2.2 Zod 契约（`packages/contracts/src/desk.ts`）**

```
import { z } from 'zod';

export const DeskTriggerModeSchema = z.enum(['poll', 'fs_watch']);
export const DeskApprovalPolicySchema = z.enum(['deny_on_prompt', 'ask_human']);
export const DeskStatusSchema = z.enum([
  'idle',
  'running',
  'in_progress',
  'completed',
  'skipped',
  'failed',
  'interrupted',
]);

export const DeskConfigSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1),
  dir_path: z.string().min(1),
  role_id: z.string().default('general'),
  rules_filename: z.string().default('DESK.md'),
  output_dirname: z.string().default('_out'),
  trigger_mode: DeskTriggerModeSchema.default('poll'),
  interval_min: z.number().int().min(1).max(1440).default(31),
  debounce_ms: z.number().int().min(1000).max(60000).default(4000),
  approval_policy: DeskApprovalPolicySchema.default('deny_on_prompt'),
  enabled: z.number().int().min(0).max(1).default(0),
  created_at: z.number().int(),
  updated_at: z.number().int(),
});

export const DeskSnapshotSchema = z.object({
  desk_id: z.string().uuid(),
  subdir: z.string(),
  rule_hash: z.string(),
  rule_snapshot: z.string(),
  files_hash: z.string(),
  files_manifest_json: z.string(),
  status: DeskStatusSchema,
  progress: z.string().nullable().optional(),
  last_note: z.string().nullable().optional(),
  last_run_id: z.string().nullable().optional(),
  last_checked_at: z.number().int(),
  updated_at: z.number().int(),
});

export const DeskDiffSchema = z.object({
  added: z.array(z.string()),
  modified: z.array(z.string()),
  removed: z.array(z.string()),
});

export const DeskReportStatusInputSchema = z.object({
  status: z.enum(['in_progress', 'completed', 'skipped', 'failed']),
  progress: z.string().optional(),
  note: z.string().min(1),
});

export type DeskConfig = z.infer<typeof DeskConfigSchema>;
export type DeskSnapshot = z.infer<typeof DeskSnapshotSchema>;
export type DeskDiff = z.infer<typeof DeskDiffSchema>;
export type DeskReportStatusInput = z.infer<typeof DeskReportStatusInputSchema>;
```

# **3\. 核心模块规格（严格控制在 2 个 ≤ 300 行文件）**

## **3.1 `server/src/domain/desk-watcher.ts`（目标 ≤ 250 行）**

职责：**纯确定性目录扫描、防抖合批与 SQLite 短路过滤（零 LLM 逻辑）**。

1. **安全扫描范围**：  
   * 仅扫描 `dir_path` 根目录（`subdir = '.'`）与**一级子目录**，禁止深层递归。  
   * 必须跳过：`.` 开头隐藏文件/目录、`output_dirname`（默认 `_out`）、`node_modules`、以及所有通过 `fs.lstatSync` 检测到的符号链接（防路径逃逸）。  
   * 仅将存在且内容非空的 `rules_filename`（默认 `DESK.md`）目录纳入候选集合。  
2. **双触发模式**：  
   * `poll` 模式：按时间槽对齐（`delay = intervalMs - (now % intervalMs)`）触发扫描；提供 `triggerNow(deskId)` 手动触发接口并带 2 分钟冷却。  
   * `fs_watch` 模式：监听目录事件，按 `debounce_ms`（默认 4000ms）防抖合批后，统一进入同一套确定性扫描逻辑。  
3. **确定性短路逻辑**：  
   * 计算当前 `ruleHash` 与 `filesHash`，与 `desk_snapshots` 上次记录比对：  
     * `ruleChanged = !prev || prev.rule_hash !== ruleHash`  
     * `filesChanged = !prev || prev.files_hash !== filesHash`  
   * 若 `!ruleChanged && !filesChanged && prev.status !== 'in_progress'`，仅更新 `last_checked_at` 并直接返回（**0 Token 消耗**）。  
   * 否则计算差量清单 `diff = { added, modified, removed }` 并派发给 `DeskRunner`。  
4. **并发与重启收敛**：  
   * 内存维护 `runningKeys: Set<string>`（`${deskId}:${subdir}`），同一目录正在执行时防重入跳过。  
   * 进程启动时执行一条 SQL，将上次崩溃遗留的 `status = 'running'` 统一收敛为 `status = 'interrupted'`（借鉴 [lib/desk/activity-store.ts](https://github.com/liliMozi/openhanako/blob/9a6cabf/lib/desk/activity-store.ts) 的启动自愈逻辑）。

## **3.2 `server/src/domain/desk-runner.ts`（目标 ≤ 250 行）**

职责：**组装只读上下文、拉起 Ephemeral Worker Run、执行后重算指纹、推送交付卡片与支持升格**。

1. **Prompt 上下文组装**：  
   * 明确告知模型这是系统自动触发的书桌巡检而非实时对话，禁止向用户提问或等待回复。  
   * 注入四块结构化信息：  
     1. `DESK.md` 只读正文（明确声明禁止修改该文件）。  
     2. 差量文件变化列表（`+ added` / `~ modified` / `- removed`）与当前目录文件概览。  
     3. 若 `prev` 存在，注入上次 `rule_snapshot`、上次 `status`、`progress` 与 `last_note`，并附带语义比对规则（仅错别字/标点微调且已 `completed` 则跳过；任务目标/条件/次数变化则按新任务重跑；`in_progress` 则继续推进）。  
     4. 产物路径规范：主动生成的文件统一写入 `<cwd>/_out/`，不污染顶层目录。  
2. **复用 Profile \+ Local MCP Gateway（保 KV-Cache）**：  
   * 读取 `config/profiles/<desk.role_id>.md` 启动标准 **Ephemeral Worker Run**，`cwd` 绑定具体触发目录，配 `5 分钟` 超时与 `AbortController`。  
   * **严守 7 个固定工具列表**：不在主工具列表硬插新工具；将 `desk_report_status(status, progress, note)` 注册为懒加载工具（经现有 `invoke_tool` 调用）或解析 Run 结构化输出写库。  
   * **审批门控**：沿用 MCP Gateway 的 `canUseTool` 与 `ApprovalGate`。命中 `write`/`exec` 时，按书桌 `approval_policy` 决定直接拒绝（`deny_on_prompt`）或挂起并推 Telegram / Web UI 审批卡片（`ask_human`，沿用 15 秒 `notifications/progress` 保活与超时兜底）。  
3. **执行后防自激重算（Post-Run Re-Hash）**：  
   * Run 正常结束后，**立刻重新扫描该目录的文件与 `DESK.md`**，将执行后的最新 `files_hash`、`files_manifest_json` 与本轮开始时的 `rule_snapshot` 原子写入 `desk_snapshots`。  
   * 若超时或失败，写入 `status = 'failed'`，保留旧指纹或记录错误摘要供后续排查。  
4. **交付卡片与「转入对话（Promote）」**：  
   * 仅当本轮产生实际动作（非 `skipped`）或失败时，向 Telegram 与 Web UI 推送精简交付卡片（书桌名、子目录、状态、摘要、耗时）。  
   * 卡片附带「转入对话」按钮：触发后将本次 `last_run_id` 的执行记录与产物迁入正式 `workspaces/<task_id>/`，无缝转为交互式会话。

# **4\. 验收测试清单（Acceptance Criteria）**

实现完成后必须通过以下 7 项自动化测试：

1. **确定性短路**：含 `DESK.md` 的书桌首次触发并 `completed` 后，目录无变化下连续扫描 3 次，`DeskRunner` 调用次数必须为 **0**。  
2. **防自激振荡**：模拟 Worker 在执行期间写入 `_out/report.md` 及同目录文件，Run 结束后立即再次扫描不得二次触发。  
3. **只读保护**：整个扫描与执行周期结束后，`DESK.md` 的 `mtimeMs` 与内容字节完全不变。  
4. **续跑不短路**：`status = 'in_progress'`（如 `progress = "2/3"`）时，即便文件无变化，下一轮扫描仍会触发续跑直至 `completed`。  
5. **路径安全**：目录内放入指向外部目录的符号链接与 `.secret/` 隐藏目录，扫描器必须完全忽略。  
6. **并发与崩溃自愈**：同一目录并发触发两次仅执行一次；数据库预置 `status = 'running'` 重启后自动收敛为 `interrupted`。  
7. **权限拦截**：`approval_policy = 'deny_on_prompt'` 下 Worker 调用 `exec` 时被 `ApprovalGate` 立即拒绝，不挂起超时。

