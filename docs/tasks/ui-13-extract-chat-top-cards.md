# UI-13：将每日早报与到期提醒卡片移出主对话页，收敛至顶栏通知弹窗

- **Feature ID**: `UI-13`
- **分支**: `fix/ui-13-extract-chat-top-cards`
- **目标用户结果**: 主对话页恢复纯粹的对话流，不再被顶部常驻的「每日早报」和「到期提醒与通知」卡片打断；用户仍可通过顶栏右侧铃铛图标（有未读时带计数角标）一键打开「通知与每日早报」弹窗查看、跳转任务或标记已读。

## 验收条件

1. `ConversationPage` 不再渲染 `DailyBriefingCard` 与 `OutboxRemindersCard`，主对话顶部仅保留分页加载按钮、未配置大模型渠道提示（仅在 `!llmConfigured` 时）与时间线对话流。
2. 顶栏右侧工具区新增「通知与每日早报」铃铛按钮，存在未读 `outboxItems` 时展示角标计数；点击打开 `NotificationsModal`（基于 `StudioDialog`），内含未读提醒/通知（支持查看并关闭弹窗跳转任务、单条/批量已读）与每日早报。
3. 自动化测试覆盖 `ConversationPage` 不再渲染上述两张卡片及 `NotificationsModal` 的有未读/无未读渲染，且 `pnpm ratchets:check`、类型检查、`@pegas/web build` 与测试通过。

## 非目标

- 不恢复已退役的独立 `InboxPage` / `BriefingPage`。
- 不修改后端 `/v1/briefing`、`/v1/inbox` 或数据库表结构。
