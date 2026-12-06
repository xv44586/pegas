# OPS-02 定时任务管理闭环与同毫秒回复卡片排序修复

- **Feature ID**: `OPS-02`
- **基线 Commit**: `64c46d9`
- **目标用户结果**：用户在左侧「定时」Tab 可清晰区分「运行中/已暂停」与「已完成（可折叠）」定时任务，并对任意定时任务执行暂停/开始、立即执行（试跑/复跑）、编辑（标题、内容、Cron/一次性时间、截止日）与删除（带二次确认）；后台定时变更和提醒审批生效后侧栏通过 SSE 自动刷新；对话流中同毫秒的用户消息与审批重定向回复卡按「先用户气泡、后回复卡」正确排序。

## 验收条件
1. 后端补齐 `PATCH /v1/schedules/:id`（编辑标题/prompt/cron/runAt/until/enabled 并重算 `nextRunAt`，清零熔断计数）、`DELETE /v1/schedules/:id`（删除）、`POST /v1/schedules/:id/run-now`（立即触发调度器执行，一次性任务可复跑并清零熔断计数）；变更与调度触发同步广播 `inbox_updated` SSE。
2. 前端 `RailSchedulesTab` 支持活跃/已完成分组、明确的操作按钮（暂停/开始、立即执行、编辑、删除二次确认）以及行内编辑表单；`StudioLeftRail` 在收到 `inbox_updated` 刷新信号时自动重载定时列表。
3. `conversation-feed.ts` 的 `placeChatRepliesAfterOrigin` 支持带 `taskId` 的同毫秒 `user_message` + `assistant_reply`（含 `approvalRedirect`），不再出现回复卡排在对应用户气泡之前。
4. 补齐 SQLite/API 集成测试、组件 SSR 测试与对话排序回归测试，完整 `pnpm check` 通过。

## 非目标
- 不改变 V3 自然语言提醒的 L1 审批策略或数据库表结构（不新增 SQLite Migration）。
- 不新增独立全屏定时仪表盘页面，保持现有左侧 `244px` 侧栏结构。

## 数据、权限与架构边界
- 复用既有 `schedules` 表、`OpsRepository`、`SingleProcessScheduler` 与 `inbox_updated` SSE 事件。
- 所有写接口走既有 `/v1/` 鉴权链路与参数校验（Cron 表达式与 ISO 时间合法性校验，非法返回 400，不存在返回 404）。

## 失败恢复与回滚
- 编辑/删除/立即执行均为单表原子更新；不存在的 ID 返回 404，无效 Cron/时间返回 400 且不修改原记录。
- 无数据库迁移；回滚直接 `git revert` 对应提交即可。
