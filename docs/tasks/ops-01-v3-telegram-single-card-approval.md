# OPS-01 Telegram 审批卡片直出 Inline Keyboard

## 用户结果

在 Telegram 收到审批通知与审批预览时，`sendMessage` 直接附带可操作的 Inline Keyboard（消除原先发出消息后再等 2 秒定时器通过 `editMessageReplyMarkup` 追加按钮的延迟），同时保留所有者私聊校验、SHA-256 摘要防漂移、两段预览审批边界与跨端处理后的过期按钮清除。

## 验收条件

- [x] `server/src/channels/telegram/approval-buttons.ts` 在 `sendNotice` 与 `sendReview` 调用 `bot.sendText` 时直接传入 `inlineButtons`（通知卡附带 `查看<subject>` / `中止`，预览卡附带 `批准` / `中止`），发送确认后持久化 `installed: true`，不再触发冗余的初始 `editMessageReplyMarkup` 请求。
- [x] 后台 `reconcile()` 仍按持久绑定清除跨端已处理或失效审批的旧按钮。
- [x] `test/ops-01-v3-telegram-approval.test.ts` 直接断言 `sendNotice` 与 `sendReview` 发出后按钮即就绪、未发出初始 `editMessageReplyMarkup`，并对实际送达按钮非空校验 `callback_data` 字节长度 `<= 64`。
- [x] `pnpm typecheck`、`pnpm check` 与 `pnpm ratchets:check` 全绿。

## 非目标

- 本任务不改变“通知卡先查看、预览卡再批准”的两段审批模型（不在通知卡直接暴露 `批准` 按钮），也不新增移动端急停控制。
- 不放宽 Telegram 非所有者私聊拦截与 `emergencyStop.paused` 期间禁止批准的安全约束。

## 数据、权限与架构边界

- `callback_data` 严格控制在 64 字节以内；所有回调仍经 `/v1/approvals/:id/resolve` 复用同一状态机与 `expectedPayloadDigest` 校验。
- 已知权衡：若 Telegram 已接受 `sendMessage` 但 HTTP 响应丢失，已送达消息带有活按钮但尚未落库 `messageId`；用户点击该按钮时会安全返回「此按钮无法核验，请打开当前审批」，不会绕过校验，但后台 `reconcile()` 无法回清该孤儿消息的键盘。

## 失败恢复与回滚方式

- 回退本任务提交即可恢复原先先发纯文本、再由 `reconcile()` 异步调用 `editMessageReplyMarkup` 挂按钮的行为；不涉及 SQLite 表结构变更。

## 验证证据（2026-12-06）

- `pnpm typecheck`（contracts / server / web / desktop）全绿。
- `pnpm ratchets:check`：4 条规则 / 788 文件检查全绿（407ms）。
- 专项与守卫回归：`test/ops-01-v3-telegram-approval.test.ts`（14/14）、`test/m2-telegram-and-ops.test.ts`（5/5）、`test/lesson-guard.test.ts`（7/7）、`test/architecture-guard.test.ts`（17/17）全绿。
- 全仓测试：`vitest run --maxWorkers=2` 94/94 活跃测试文件（681 passed，11 个环境门控文件 / 35 skipped）全绿（含并发负载下超时后单独复跑全绿的 3 个文件 26/26）。
