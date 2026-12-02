# UI-11: 统一异步收件箱（Inbox Zero 分流 + 按 Task 聚合 + 左列表右详情 + 简报收敛）

## Feature ID 与目标用户结果
- **Feature ID**：`UI-11`（联动推进 `AO-03` 前端 Outbox 历史查看与 `AO-09` 待处理队列入口）
- **变更分级**：**High-Risk**（包含 SQLite Migration `009_outbox_read_state.sql`）
- **目标用户结果**：
  1. 左侧导航保持 5 个一级 Tab：`对话` → `收件箱`（带待处理/未读角标）→ `任务` → `书桌` → `记忆与项目`；原「简报」收敛为收件箱内的「每日简报」子标签，原有每日简报与 Harness 复盘功能完整保留。
  2. 收件箱采用 **Inbox Zero 三层分流 + 左列表右详情** 布局：
     - **待处理**：审批门控、预算待续跑、当前疑似卡死任务，选中后在右侧直接通过 `DecisionCard` / `BudgetDecisionCard` 原地拍板；
     - **未读动态**：后端 `outbox_messages` 通知（交付、告警、跟进、简报等），按 `taskId` 聚合折叠防刷屏，点击即标为已读，支持归档与一键「全部已读」；
     - **每日简报**：直接嵌入 `BriefingPage`；
     - **历史归档**：全量历史通知，支持按类型与关键词过滤及取消归档。
  3. 顶部 `DynamicCapsule` 保持轻量化实时雷达定位，并在底部提供「进入收件箱」快捷入口。

## 验收条件
1. SQLite Migration `009_outbox_read_state.sql` 为 `outbox_messages` 新增可空列 `read_at TEXT`、`archived_at TEXT` 与查询索引，旧库升级零数据丢失且重复运行迁移器幂等。
2. 后端新增 `GET /v1/inbox` 与 `POST /v1/inbox/state`（支持 `read` / `unread` / `archive` / `unarchive` / `read_all`），经 `AlwaysOnRepository` 落库持久化。
3. 前端 `buildInboxModel` 按 `taskId` 聚合 Outbox 线程、计算待处理/未读角标并支持类型与关键词过滤。
4. `InboxPage` 完整接入 `App.tsx` 左侧导航、`CommandPaletteModal` 与顶部 `DynamicCapsule` 入口。
5. 新增真实 SQLite 迁移 + HTTP API 往返 + 前端聚合逻辑自动化测试，且 `pnpm check` 与 `pnpm --filter @pegas/web build` 全绿通过。

## 非目标
- 不改变后端 `TaskWatchdog`、`AlwaysOnRuntime` 的事件产生与 Telegram 投递规则。
- 不引入邮件/外部 IM 双向同步。

## 数据、权限与架构边界
- `outbox_messages` 仍是唯一通知事实源；已读/归档状态通过新增可空列落库，不复制第二套通知表。
- API 遵循既有 `/v1/*` 鉴权边界（`routes-v23.ts`）。

## 失败恢复与回滚方式（High-Risk 必填）
- **幂等与向后兼容**：`009_outbox_read_state.sql` 仅使用 `ALTER TABLE outbox_messages ADD COLUMN read_at TEXT` / `archived_at TEXT` 和 `CREATE INDEX IF NOT EXISTS`，所有旧记录默认 `NULL`（向后兼容现有 `SELECT *` 与 `INSERT` 语句）。
- **失败恢复**：迁移由 `MigrationRunner` 在单事务内执行，失败自动回滚不留下半迁移状态。
- **回滚方式**：回退代码分支即可；即使旧版本代码读取已执行 `009` 的数据库，新增可空列不影响旧版 `INSERT`/`SELECT` 逻辑，无需破坏性降级表结构。
