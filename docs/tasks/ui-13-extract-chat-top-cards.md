# UI-13：主对话与顶栏降噪（移出顶部卡片并退役顶栏中央胶囊）

- **Feature ID**: `UI-13`（并退役 `UI-04`）
- **分支**: `fix/ui-13-extract-chat-top-cards`
- **目标用户结果**:
  1. 主对话页恢复纯粹的对话流，不再被顶部常驻的「每日早报」和「到期提醒与通知」卡片打断；用户仍可通过顶栏右侧铃铛图标（有未读时带计数角标）一键打开「通知与每日早报」弹窗查看、跳转任务或标记已读。
  2. 彻底移除顶栏中央长期占据视觉的 `DynamicCapsule`（运行正常 / 昨日花销 / 槽位面板），空闲时顶栏中央完全留白；仅在断线重连时于「主对话」旁显示紧凑状态徽标，以及仅在有运行中任务或桌面 CUA 活跃时于顶栏右侧按需出现紧凑的 `EmergencyStopButton`（「停止 / 急停」）。

## 验收条件

1. `ConversationPage` 不再渲染 `DailyBriefingCard` 与 `OutboxRemindersCard`，主对话顶部仅保留分页加载按钮、未配置大模型渠道提示（仅在 `!llmConfigured` 时）与时间线对话流。
2. 顶栏右侧工具区新增「通知与每日早报」铃铛按钮（`NotificationsBell`），存在未读 `outboxItems` 时展示角标计数；点击打开 `NotificationsModal`（基于 `StudioDialog`），内含未读提醒/通知（支持查看并关闭弹窗跳转任务、单条/批量已读）与每日早报。
3. 物理移除 `web/src/components/studio/DynamicCapsule.tsx` 及 `useWorkspaceData` 中多余的 `yesterdaySpendUsd` 预拉取；`App.tsx` 顶栏中央留白，仅在 `!sseConnected` 时显示「连接恢复中」徽标，并在有运行中任务或 CUA 活跃时渲染 `EmergencyStopButton`。
4. 自动化测试覆盖 `ConversationPage`、`NotificationsModal`、`DynamicCapsule.tsx` 物理移除与 `EmergencyStopButton` 空闲/运行态渲染，且 `pnpm ratchets:check`、类型检查、`@pegas/web build` 与测试通过。

## 非目标

- 不恢复已退役的独立 `InboxPage` / `BriefingPage`。
- 不修改后端 `/v1/briefing`、`/v1/inbox`、`/v1/ops/emergency` 或数据库表结构。
