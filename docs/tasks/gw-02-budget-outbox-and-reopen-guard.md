# Task: GW-02 补齐预算暂停/部分交付 Outbox 通知与 reopen 状态守卫

- **Feature ID**: `GW-02`
- **基线 Commit**: `a32616f`
- **目标用户结果**：
  1. Worker 触及工具步数预算上限进入 `waiting_continue` 时，同事务写入 `outbox_messages`（`urgent`），确保 Telegram 等外部通道也能收到预算暂停提醒。
  2. 用户选择「接受部分结果（`accept_partial`）」时，继承原任务发起通道并同事务写入 `delivery_card` Outbox。
  3. `POST /v1/tasks/:id/reopen` 拦截 `waiting_continue` 状态（返回 409），防止绕过预算决策卡并遗留未关闭的 `budget_override` 审批；当目标任务处于 `running` 时（如 Watchdog 中止并重跑）先 `cancel` 旧 Run/进程组再启新 Run。

## 验收条件

1. `parkWorkerAtToolBudget` 在 SQLite 同事务内写入 `outbox_messages`（`kind = 'approval_request'`, `priority = 'urgent'`）。
2. `resolveBudgetContinuation(..., { action: 'accept_partial' })` 在同事务内写入 `delivery_card` Outbox 并使用原任务的 `sourceChannel`。
3. `POST /v1/tasks/:id/reopen` 对 `waiting_continue` 返回 409；对 `running` 任务先调用 `runManager.cancel(taskId)` 再启新 Run。
4. 补充自动化回归测试，且 `pnpm check` 通过。

## 非目标

- 不改动前端 `BudgetDecisionCard` 交互样式或预算步数默认值（200）。

## 数据、权限与架构边界

- 复用 `outbox_messages` 表与 `AlwaysOnRepository.enqueueOutbox`，无 Migration 变更。

## 失败恢复与回滚方式

- 无 schema 变更，可直接 `git revert` 回滚。
