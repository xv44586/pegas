# AO-07: Watchdog 告警前端通知接线与对话流 `task_card` 专属渲染

## Feature ID 与目标用户结果
- **Feature ID**：`AO-07`（Task Watchdog 运行态定期巡检、Router 汇报门控与实时生命体征）
- **目标用户结果**：
  1. 当后台任务进入疑似卡死（`stalled`）或触发人工审批（`approval_requested`）时，Desktop 端通过预留的 `window.pegasDesktop.notify(title, body)` 弹出系统通知，Web 端在已授权时回退至浏览器 `Notification` API，并对同一次卡死/审批去重防刷屏。
  2. 对话流中的 Watchdog `task_card` 事件（`escalate_stalled` / `ambient_update`）不再落入普通助手 Markdown 文本和 👍/👎 反馈栏，而是渲染为语义清晰的紧凑状态条（含 Watchdog 标识、背景说明与「完整档案」入口）；同时保持现有「运行中卡死 → `LiveRunCard` 切决策卡 + 顶部 `DynamicCapsule` 警示；恢复/结束后实时高亮撤回」的交互不变。

## 验收条件
1. 新增纯逻辑通知分发模块（`web/src/api/notifications.ts`），支持：
   - 优先调用 `window.pegasDesktop.notify(title, body)`；
   - 无 Desktop Bridge 时，若浏览器 `Notification.permission === 'granted'`，调用浏览器 `Notification`；
   - `run_liveness` 仅在某 `(taskId, runId)` **首次**从非 `stalled` 转入 `stalled`（且非初始拉取/同一卡死周期重复广播）时发通知，恢复后再次卡死可重新通知；
   - `approval_requested` 按 `approvalId` 去重发通知。
2. 在 `usePegasSse` 主链路中接入该通知分发器，确保真实 SSE 推送时立即触达。
3. 在 `ConversationRunCards.tsx` / `ConversationPage.tsx` 中为 `ev.kind === 'task_card'` 增加专属渲染组件 `WatchdogNoticeCard`（区分 `escalate_stalled` 警示态与 `ambient_update` 巡检态，附「完整档案」按钮，不展示 `RunFeedbackBar`）。
4. 补充单元测试覆盖通知去重/恢复再触发/Desktop 与 Browser 分发路径，以及 `task_card` 渲染契约，并全绿通过 `pnpm check`。

## 非目标
- 本次不在 Web/Desktop 新增独立的「收件箱」页面（与用户确认后再决定是否收敛进顶部 `DynamicCapsule` 抽屉）。
- 不修改后端 `TaskWatchdog` 阈值策略或 `ConversationRunCards` / `DynamicCapsule` 现有实时决策卡交互。
- 不修改数据库 Schema 或 Electron 主进程打包配置。

## 数据、权限与架构边界
- 仅涉及 `web/src/` 前端通知封装、SSE 消费接线与对话流卡片渲染；不新增服务端状态或绕过既有 SSE 契约。
- 浏览器 `Notification` 权限不强行弹窗打扰：仅在用户已授权时直接使用，或通过桌面端 IPC 原生通知下发。
