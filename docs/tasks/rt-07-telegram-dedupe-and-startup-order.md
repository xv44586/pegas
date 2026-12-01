# Task: RT-07 修复 Telegram 去重覆写、服务启动顺序回归与 Project 改绑闭环

- **Feature ID**: `RT-07`
- **基线 Commit**: `a32616f`
- **目标用户结果**：
  1. Telegram 入站消息保留原始 `message.message_id` 用于重复投递去重与用户消息回复追踪，不再被机器人回执 `sentMessageId` 覆写；机器人回执 ID 单独写入 `replyEventId` 或已发送 Outbox 映射，确保回复机器人消息仍可命中原任务。
  2. 服务启动时先完成 `server.listen()` 与 `reloadTelegramBot()`，再启动 `alwaysOnRuntime`、`scheduler` 和 `deskWatcher`，防止重启瞬间丢弃积压的 Telegram Outbox 消息或到期每日简报。
  3. Telegram 回环调用 `/v1/messages` 在 `config.host` 为 `0.0.0.0` / `::` 时自动归一化为 `127.0.0.1`。
  4. `manage_meta` 的 `reassign_project` 按 `docs/architecture.md §2.3` 补齐 `workspaceMode` 更新、`project_reassigned` 时间线事件、SSE 广播以及运行中任务目录变化时的重启。

## 验收条件

1. Telegram 同一 `message_id` 重投时命中去重，不重复建 Task；回复机器人发出的派发确认消息也能通过 `alwaysOn.findTaskIdByExternalMessage` 找到目标 `taskId`。
2. `test/architecture-guard.test.ts` 断言 `reloadTelegramBot()` 位于 `alwaysOnRuntime.start()` 与 `scheduler.start()` 之前。
3. `executeMetaDecision(..., 'reassign_project', ...)` 写入 `project_reassigned` 事件并广播 SSE，运行中任务目录变更时先取消旧 Run 并重启。
4. `pnpm check` 通过。

## 非目标

- 不重构 Telegram polling 为异步合批（将在后续 `AO-01`/`OPS-01` 专项中统一治理）。

## 数据、权限与架构边界

- 复用既有 `outbox_messages` 与 `timeline_events` 表结构，无 Migration 变更。

## 失败恢复与回滚方式

- 无 schema 变更，可直接 `git revert` 回滚。
